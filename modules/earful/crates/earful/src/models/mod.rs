//! Whisper models (design 6, speech-transcription spec): the compiled-in [`catalogue`], the models folder
//! (`$XDG_DATA_HOME/earful/models/`, files 0644), `models.list`, `models.install` and `models.remove`, and the
//! `model` need in `State.needs`.
//!
//! An install runs on its own thread: it downloads to `<file>.partial` ([`download`]), checks the SHA-256,
//! renames the file into place and then selects the model in the config (once no dictation is active). Progress
//! goes out as `event.models` through the hub, at most every 250 ms; failures end with state `failed` and a
//! `detail`, and the partial file is deleted. A file under its final name has passed the check, so listing only
//! compares its size. `models.remove` of a model that is downloading cancels the download.

pub mod catalogue;
pub mod download;

use std::collections::HashMap;
use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use earful_proto::types::{ConfigPatch, ModelEntry, ModelProgress, ModelProgressState, Need};
use tokio::sync::watch;

use crate::config::Store;
use crate::events::Hub;
use catalogue::{Catalogue, Entry};
use download::{DownloadError, Fetch};

/// Why a models call was refused.
#[derive(Debug)]
pub enum ModelError {
    /// The catalogue has no model with this id.
    NotFound(String),
    /// The model is selected and a dictation is active.
    Busy,
    /// The models folder cannot be used.
    Io(io::Error),
}

impl std::fmt::Display for ModelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ModelError::NotFound(id) => write!(f, "no model has the id `{id}`"),
            ModelError::Busy => write!(f, "the selected model is in use by a dictation"),
            ModelError::Io(err) => write!(f, "{err}"),
        }
    }
}

/// The model manager. Cheap to clone.
#[derive(Debug, Clone)]
pub struct Models {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    dir: PathBuf,
    fetch: Fetch,
    hub: Hub,
    config: Store,
    /// Downloads in progress, by model id, with their cancel flags.
    running: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// How many downloads run; the server does not idle out while any do.
    active: watch::Sender<usize>,
}

impl Models {
    /// A manager for the models in `dir`, checked against the config's catalogue.
    pub fn new(dir: PathBuf, fetch: Fetch, hub: Hub, config: Store) -> Models {
        Models {
            inner: Arc::new(Inner {
                dir,
                fetch,
                hub,
                config,
                running: Mutex::new(HashMap::new()),
                active: watch::Sender::new(0),
            }),
        }
    }

    fn catalogue(&self) -> &Catalogue {
        self.inner.config.catalogue()
    }

    fn entry(&self, id: &str) -> Result<Entry, ModelError> {
        self.catalogue()
            .get(id)
            .cloned()
            .ok_or_else(|| ModelError::NotFound(id.into()))
    }

    fn final_path(&self, entry: &Entry) -> PathBuf {
        self.inner.dir.join(&entry.file)
    }

    fn partial_path(&self, entry: &Entry) -> PathBuf {
        self.inner.dir.join(format!("{}.partial", entry.file))
    }

    fn is_installed(&self, entry: &Entry) -> bool {
        fs::metadata(self.final_path(entry))
            .is_ok_and(|m| m.is_file() && m.len() == entry.size_bytes)
    }

    /// The installed file of model `id`, if it is installed.
    pub fn path(&self, id: &str) -> Option<PathBuf> {
        let entry = self.catalogue().get(id)?;
        self.is_installed(entry).then(|| self.final_path(entry))
    }

    /// The installed file of the model the config selects: what the transcriber loads. `None` means the
    /// dictation must fail with `error_model`.
    pub fn selected_path(&self) -> Option<PathBuf> {
        self.path(&self.inner.config.get().model)
    }

    /// The catalogue with what is installed and selected.
    pub fn list(&self) -> Vec<ModelEntry> {
        let selected = self.inner.config.get().model;
        self.catalogue()
            .entries()
            .iter()
            .map(|entry| ModelEntry {
                id: entry.id.clone(),
                size_bytes: entry.size_bytes,
                english_only: entry.english_only,
                installed: self.is_installed(entry),
                selected: entry.id == selected,
            })
            .collect()
    }

    /// Sets `State.needs` from whether the selected model is installed; subscribers hear only of a change.
    pub fn refresh_needs(&self) {
        let missing = self.selected_path().is_none();
        self.inner.hub.update_state(|state| {
            let has = state.needs.contains(&Need::Model);
            if missing && !has {
                state.needs.push(Need::Model);
            } else if !missing && has {
                state.needs.retain(|n| *n != Need::Model);
            }
        });
    }

    /// Watches how many downloads run.
    pub fn watch_active(&self) -> watch::Receiver<usize> {
        self.inner.active.subscribe()
    }

    /// Cancels every download, as the service stops.
    pub fn cancel_all(&self) {
        if let Ok(running) = self.inner.running.lock() {
            for flag in running.values() {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }

    fn publish(
        &self,
        entry: &Entry,
        state: ModelProgressState,
        received: u64,
        detail: Option<String>,
    ) {
        self.inner.hub.publish_models(ModelProgress {
            id: entry.id.clone(),
            state,
            received_bytes: received,
            total_bytes: entry.size_bytes,
            detail,
        });
    }

    /// Starts installing model `id` and returns at once. Installing a model that is installed selects it;
    /// installing one that is downloading does nothing more.
    pub fn install(&self, id: &str) -> Result<(), ModelError> {
        let entry = self.entry(id)?;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut running = self
                .inner
                .running
                .lock()
                .map_err(|_| ModelError::Io(io::Error::other("the models lock is poisoned")))?;
            if running.contains_key(id) {
                return Ok(());
            }
            running.insert(id.into(), cancel.clone());
            self.inner.active.send_modify(|n| *n += 1);
        }
        let models = self.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("earful-install-{id}"))
            .spawn(move || {
                models.run_install(&entry, &cancel);
                if let Ok(mut running) = models.inner.running.lock() {
                    running.remove(&entry.id);
                }
                models.inner.active.send_modify(|n| *n -= 1);
            });
        if let Err(err) = spawned {
            if let Ok(mut running) = self.inner.running.lock() {
                running.remove(id);
            }
            self.inner.active.send_modify(|n| *n -= 1);
            return Err(ModelError::Io(err));
        }
        Ok(())
    }

    fn run_install(&self, entry: &Entry, cancel: &AtomicBool) {
        let fail = |detail: String, received: u64| {
            self.publish(entry, ModelProgressState::Failed, received, Some(detail));
        };
        if !self.is_installed(entry)
            && let Err(err) = self.fetch(entry, cancel)
        {
            let partial = self.partial_path(entry);
            let received = fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
            let _ = fs::remove_file(&partial);
            fail(err.to_string(), received);
            return;
        }
        // Select it once no dictation is active, so a running dictation keeps the settings it started with.
        while !self.inner.hub.state().sessions.is_empty() {
            if cancel.load(Ordering::Relaxed) {
                fail(DownloadError::Cancelled.to_string(), entry.size_bytes);
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let selected = self.inner.config.set(ConfigPatch {
            model: Some(entry.id.clone()),
            ..ConfigPatch::default()
        });
        self.refresh_needs();
        match selected {
            Ok(_) => self.publish(entry, ModelProgressState::Installed, entry.size_bytes, None),
            Err(err) => fail(
                format!("installed, but it could not be selected: {err}"),
                entry.size_bytes,
            ),
        }
    }

    /// Downloads, verifies and renames into place.
    fn fetch(&self, entry: &Entry, cancel: &AtomicBool) -> Result<(), DownloadError> {
        fs::create_dir_all(&self.inner.dir)?;
        let partial = self.partial_path(entry);
        self.publish(entry, ModelProgressState::Downloading, 0, None);
        // The report with every byte in is when the checksum is computed.
        download::download(
            entry,
            &partial,
            &self.inner.fetch,
            cancel,
            &mut |received| {
                let state = if received < entry.size_bytes {
                    ModelProgressState::Downloading
                } else {
                    ModelProgressState::Verifying
                };
                self.publish(entry, state, received, None);
            },
        )?;
        if cancel.load(Ordering::Relaxed) {
            return Err(DownloadError::Cancelled);
        }
        place(&partial, &self.final_path(entry))?;
        Ok(())
    }

    /// Deletes model `id`, or cancels its download. Removing a model that is not installed does nothing.
    /// Refused with `Busy` for the selected model while a dictation is active.
    pub fn remove(&self, id: &str) -> Result<(), ModelError> {
        let entry = self.entry(id)?;
        if let Ok(running) = self.inner.running.lock()
            && let Some(flag) = running.get(id)
        {
            flag.store(true, Ordering::Relaxed);
            return Ok(());
        }
        if self.inner.config.get().model == id && !self.inner.hub.state().sessions.is_empty() {
            return Err(ModelError::Busy);
        }
        for path in [self.final_path(&entry), self.partial_path(&entry)] {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => return Err(ModelError::Io(err)),
            }
        }
        self.refresh_needs();
        Ok(())
    }
}

/// Moves a verified partial file to its final name (mode 0644) and syncs the folder.
fn place(partial: &Path, target: &Path) -> io::Result<()> {
    fs::set_permissions(partial, fs::Permissions::from_mode(0o644))?;
    fs::rename(partial, target)?;
    if let Some(dir) = target.parent() {
        fs::File::open(dir)?.sync_all()?;
    }
    Ok(())
}
