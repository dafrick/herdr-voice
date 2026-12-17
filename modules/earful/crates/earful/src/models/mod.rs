//! Whisper models (design 6, speech-transcription spec): the compiled-in [`catalogue`], the models folder
//! (`$XDG_DATA_HOME/earful/models/`, files 0644), `models.list`, `models.install`, `models.cancel` and
//! `models.remove`, and the `model` need in `State.needs`.
//!
//! An install runs on its own thread. It first makes sure the voice activity model is there, then downloads the
//! Whisper model to `<file>.partial` and checks its SHA-256 ([`download`]). Then it commits, once no dictation is
//! active: under the lock of the downloads in progress and the hub's state lock, it renames the file into place
//! and selects the model. Until that commit `models.cancel` stops it (state `cancelled`, partial file deleted);
//! after it, nothing can, and it ends `installed`. Progress goes out as `event.models` at most every 250 ms;
//! failures end with `failed` and a `detail`. A file under its final name has passed the check, so listing only
//! compares its size.

pub mod catalogue;
pub mod download;

use std::collections::HashMap;
use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use earful_proto::types::{
    ConfigPatch, ModelEntry, ModelProgress, ModelProgressState, Need, Session,
};
use tokio::sync::watch;

use crate::config::{ConfigError, Store};
use crate::events::Hub;
use catalogue::{Catalogue, Entry};
use download::{DownloadError, Fetch};

/// Why a models call was refused.
#[derive(Debug)]
pub enum ModelError {
    /// The catalogue has no model with this id.
    NotFound(String),
    /// The model is selected and this dictation is active.
    Busy(Box<Session>),
    /// The model is downloading; cancel it first.
    Downloading(String),
    /// The models folder cannot be used.
    Io(io::Error),
}

impl std::fmt::Display for ModelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ModelError::NotFound(id) => write!(f, "no model has the id `{id}`"),
            ModelError::Busy(_) => write!(f, "the selected model is in use by a dictation"),
            ModelError::Downloading(id) => {
                write!(f, "{id} is downloading; cancel it first with models.cancel")
            }
            ModelError::Io(err) => write!(f, "{err}"),
        }
    }
}

/// A download in progress.
#[derive(Debug)]
struct Running {
    cancel: Arc<AtomicBool>,
    /// Past the commit: the file is in place and the model selected; it can no longer be cancelled.
    committed: bool,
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
    /// Installs in progress, by model id. Taken before the hub's state lock, never after it.
    running: Mutex<HashMap<String, Running>>,
    /// How many installs run; the server does not idle out while any do.
    active: watch::Sender<usize>,
    /// The last SHA-256 check of the voice activity file: its size and modification time, and whether it matched.
    vad_check: Mutex<Option<(u64, SystemTime, bool)>>,
    /// Held while the companion downloads, so two installs never write its partial file at once.
    vad_fetch: Mutex<()>,
}

/// How an install ended.
enum End {
    Installed,
    Cancelled(u64),
    Failed(String, u64),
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
                vad_check: Mutex::new(None),
                vad_fetch: Mutex::new(()),
            }),
        }
    }

    fn catalogue(&self) -> &Catalogue {
        self.inner.config.catalogue()
    }

    /// The Whisper model or companion with this id, and whether it is the companion.
    fn entry(&self, id: &str) -> Result<(Entry, bool), ModelError> {
        if let Some(entry) = self.catalogue().get(id) {
            return Ok((entry.clone(), false));
        }
        match self.catalogue().vad() {
            Some(vad) if vad.id == id => Ok((vad.clone(), true)),
            _ => Err(ModelError::NotFound(id.into())),
        }
    }

    /// Whether the voice activity file is there and matches its SHA-256. It is small (885 kB), so it is hashed,
    /// once per change of its size or modification time; a corrupt one counts as missing and is reinstalled.
    fn vad_verified(&self, vad: &Entry) -> bool {
        let path = self.final_path(vad);
        let Ok(meta) = fs::metadata(&path) else {
            return false;
        };
        if !meta.is_file() || meta.len() != vad.size_bytes {
            return false;
        }
        let Ok(modified) = meta.modified() else {
            return false;
        };
        let Ok(mut cache) = self.inner.vad_check.lock() else {
            return false;
        };
        if let Some((len, at, ok)) = *cache
            && len == meta.len()
            && at == modified
        {
            return ok;
        }
        let ok = download::hash_file(&path, &AtomicBool::new(false))
            .is_ok_and(|digest| digest.eq_ignore_ascii_case(&vad.sha256));
        *cache = Some((meta.len(), modified, ok));
        ok
    }

    fn running(&self) -> Result<MutexGuard<'_, HashMap<String, Running>>, ModelError> {
        self.inner
            .running
            .lock()
            .map_err(|_| ModelError::Io(io::Error::other("the models lock is poisoned")))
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

    /// The installed voice activity model, if the catalogue has one and it is installed.
    pub fn vad_path(&self) -> Option<PathBuf> {
        let vad = self.catalogue().vad()?;
        self.vad_verified(vad).then(|| self.final_path(vad))
    }

    /// Whether everything a dictation needs is installed: the selected model and, when the catalogue has one, the
    /// voice activity model.
    fn ready(&self) -> bool {
        self.selected_path().is_some()
            && (self.catalogue().vad().is_none() || self.vad_path().is_some())
    }

    /// The catalogue with what is installed and selected, the companion (voice activity) model last.
    pub fn list(&self) -> Vec<ModelEntry> {
        let selected = self.inner.config.get().model;
        let mut list: Vec<ModelEntry> = self
            .catalogue()
            .entries()
            .iter()
            .map(|entry| ModelEntry {
                id: entry.id.clone(),
                size_bytes: entry.size_bytes,
                english_only: entry.english_only,
                installed: self.is_installed(entry),
                selected: entry.id == selected,
                companion: false,
            })
            .collect();
        if let Some(vad) = self.catalogue().vad() {
            list.push(ModelEntry {
                id: vad.id.clone(),
                size_bytes: vad.size_bytes,
                english_only: false,
                installed: self.vad_verified(vad),
                selected: false,
                companion: true,
            });
        }
        list
    }

    /// Sets `State.needs` from whether the selected model (and the voice activity model) is installed;
    /// subscribers hear only of a change.
    pub fn refresh_needs(&self) {
        let missing = !self.ready();
        self.inner.hub.update_state(|state| {
            let has = state.needs.contains(&Need::Model);
            if missing && !has {
                state.needs.push(Need::Model);
            } else if !missing && has {
                state.needs.retain(|n| *n != Need::Model);
            }
        });
    }

    /// Watches how many installs run.
    pub fn watch_active(&self) -> watch::Receiver<usize> {
        self.inner.active.subscribe()
    }

    /// Cancels every install that has not committed, as the service stops.
    pub fn cancel_all(&self) {
        if let Ok(running) = self.inner.running.lock() {
            for job in running.values().filter(|j| !j.committed) {
                job.cancel.store(true, Ordering::Relaxed);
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

    /// Starts installing model `id` and returns at once. Installing a model that is installed checks its SHA-256
    /// and selects it, or downloads it again when the file is damaged; installing one that is downloading does
    /// nothing more.
    pub fn install(&self, id: &str) -> Result<(), ModelError> {
        let (entry, companion) = self.entry(id)?;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut running = self.running()?;
            if running.contains_key(id) {
                return Ok(());
            }
            running.insert(
                id.into(),
                Running {
                    cancel: cancel.clone(),
                    committed: false,
                },
            );
            self.inner.active.send_modify(|n| *n += 1);
        }
        let models = self.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("earful-install-{id}"))
            .spawn(move || {
                let end = if companion {
                    models.run_companion(&entry, &cancel)
                } else {
                    models.run_install(&entry, &cancel)
                };
                if let Ok(mut running) = models.inner.running.lock() {
                    running.remove(&entry.id);
                }
                models.refresh_needs();
                match end {
                    End::Installed => models.publish(
                        &entry,
                        ModelProgressState::Installed,
                        entry.size_bytes,
                        None,
                    ),
                    End::Cancelled(received) => models.publish(
                        &entry,
                        ModelProgressState::Cancelled,
                        received,
                        Some(DownloadError::Cancelled.to_string()),
                    ),
                    End::Failed(detail, received) => {
                        models.publish(&entry, ModelProgressState::Failed, received, Some(detail))
                    }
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

    /// Deletes a partial file and says how much it held.
    fn discard(&self, entry: &Entry) -> u64 {
        let partial = self.partial_path(entry);
        let received = fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
        let _ = fs::remove_file(&partial);
        received
    }

    /// Installs the companion alone (`models.install` of its id): download, verify, rename; nothing is selected.
    fn run_companion(&self, entry: &Entry, cancel: &AtomicBool) -> End {
        let _one_at_a_time = self.inner.vad_fetch.lock();
        self.publish(entry, ModelProgressState::Downloading, 0, None);
        let mut progress = |received: u64| {
            let state = if received < entry.size_bytes {
                ModelProgressState::Downloading
            } else {
                ModelProgressState::Verifying
            };
            self.publish(entry, state, received, None);
        };
        if let Err(err) = self.fetch(entry, cancel, &mut progress) {
            let received = self.discard(entry);
            return match err {
                DownloadError::Cancelled => End::Cancelled(received),
                err => End::Failed(err.to_string(), received),
            };
        }
        match self.commit_companion(entry, cancel) {
            Ok(Ok(())) => End::Installed,
            Ok(Err(err)) => End::Failed(
                format!("it could not be installed: {err}"),
                entry.size_bytes,
            ),
            Err(()) => End::Cancelled(self.discard(entry)),
        }
    }

    /// Renames a verified companion into place unless cancelled, under the installs lock.
    fn commit_companion(&self, entry: &Entry, cancel: &AtomicBool) -> Result<io::Result<()>, ()> {
        let Ok(mut running) = self.inner.running.lock() else {
            return Ok(Err(io::Error::other("the models lock is poisoned")));
        };
        if cancel.load(Ordering::Relaxed) {
            return Err(());
        }
        if let Some(job) = running.get_mut(&entry.id) {
            job.committed = true;
        }
        Ok(place(&self.partial_path(entry), &self.final_path(entry)))
    }

    fn run_install(&self, entry: &Entry, cancel: &AtomicBool) -> End {
        let ended = |err: DownloadError, received: u64| match err {
            DownloadError::Cancelled => End::Cancelled(received),
            err => End::Failed(err.to_string(), received),
        };
        let one_at_a_time = self.inner.vad_fetch.lock();
        if let Some(vad) = self.catalogue().vad().cloned()
            && !self.vad_verified(&vad)
        {
            let fetched = self.fetch(&vad, cancel, &mut |_| {}).and_then(|()| {
                place(&self.partial_path(&vad), &self.final_path(&vad)).map_err(DownloadError::Io)
            });
            if let Err(err) = fetched {
                self.discard(&vad);
                return match err {
                    DownloadError::Cancelled => End::Cancelled(0),
                    err => End::Failed(format!("the voice activity model: {err}"), 0),
                };
            }
        }
        drop(one_at_a_time);
        // An installed file is checked against its SHA-256 here, not when listed or at a start. One that does not
        // match is damaged: it is deleted (once no dictation uses it), so a failed download leaves the model not
        // installed rather than a file known to be bad, and then downloaded again. A file that cannot be read is
        // not proven damaged; it is kept and the install fails.
        let installed = self.is_installed(entry) && {
            self.publish(entry, ModelProgressState::Verifying, entry.size_bytes, None);
            match download::hash_file(&self.final_path(entry), cancel) {
                Ok(sum) if sum == entry.sha256 => true,
                Ok(_) => match self.remove_damaged(entry, cancel) {
                    Ok(()) => false,
                    Err(None) => return End::Cancelled(0),
                    Err(Some(err)) => {
                        return End::Failed(
                            format!(
                                "the installed file is damaged and could not be deleted: {err}"
                            ),
                            0,
                        );
                    }
                },
                Err(DownloadError::Cancelled) => return End::Cancelled(0),
                Err(err) => {
                    return End::Failed(format!("the installed file cannot be read: {err}"), 0);
                }
            }
        };
        if !installed {
            self.publish(entry, ModelProgressState::Downloading, 0, None);
            let mut progress = |received: u64| {
                let state = if received < entry.size_bytes {
                    ModelProgressState::Downloading
                } else {
                    ModelProgressState::Verifying
                };
                self.publish(entry, state, received, None);
            };
            if let Err(err) = self.fetch(entry, cancel, &mut progress) {
                return ended(err, self.discard(entry));
            }
        }
        // Commit once no dictation is active, so a running dictation keeps the settings it started with.
        loop {
            match self.commit(entry, cancel, installed) {
                Ok(Some(Ok(()))) => return End::Installed,
                Ok(Some(Err(err))) => {
                    return End::Failed(
                        format!("it could not be installed or selected: {err}"),
                        entry.size_bytes,
                    );
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(()) => return End::Cancelled(self.discard(entry)),
            }
        }
    }

    /// Deletes `entry`'s installed file, which failed its check, once no dictation is active. `Err(None)` when
    /// cancelled while waiting, `Err(Some(_))` when it cannot be deleted.
    fn remove_damaged(&self, entry: &Entry, cancel: &AtomicBool) -> Result<(), Option<io::Error>> {
        let delete = || match fs::remove_file(self.final_path(entry)) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err),
            _ => Ok(()),
        };
        let deleted = loop {
            match self.inner.hub.while_idle(delete) {
                Ok(deleted) => break deleted,
                Err(_busy) if cancel.load(Ordering::Relaxed) => return Err(None),
                Err(_busy) => std::thread::sleep(Duration::from_millis(50)),
            }
        };
        self.refresh_needs();
        deleted.map_err(Some)
    }

    /// One try at the commit. `Err` when cancelled, `Ok(None)` while a dictation is active.
    fn commit(
        &self,
        entry: &Entry,
        cancel: &AtomicBool,
        installed: bool,
    ) -> Result<Option<Result<(), ConfigError>>, ()> {
        let Ok(mut running) = self.inner.running.lock() else {
            return Ok(Some(Err(
                io::Error::other("the models lock is poisoned").into()
            )));
        };
        if cancel.load(Ordering::Relaxed) {
            return Err(());
        }
        let done = self.inner.hub.while_idle(|| {
            if !installed {
                place(&self.partial_path(entry), &self.final_path(entry))?;
            }
            self.inner.config.set(ConfigPatch {
                model: Some(entry.id.clone()),
                ..ConfigPatch::default()
            })?;
            Ok(())
        });
        match done {
            Ok(result) => {
                if let Some(job) = running.get_mut(&entry.id) {
                    job.committed = true;
                }
                Ok(Some(result))
            }
            Err(_session) => Ok(None),
        }
    }

    /// Downloads and verifies into the partial file.
    fn fetch(
        &self,
        entry: &Entry,
        cancel: &AtomicBool,
        progress: &mut dyn FnMut(u64),
    ) -> Result<(), DownloadError> {
        fs::create_dir_all(&self.inner.dir)?;
        download::download(
            entry,
            &self.partial_path(entry),
            &self.inner.fetch,
            cancel,
            progress,
        )
    }

    /// Cancels the install of model `id`. True when one was running and had not committed yet.
    pub fn cancel(&self, id: &str) -> Result<bool, ModelError> {
        self.entry(id)?;
        let running = self.running()?;
        Ok(match running.get(id) {
            Some(job) if !job.committed => {
                job.cancel.store(true, Ordering::Relaxed);
                true
            }
            _ => false,
        })
    }

    /// Deletes model `id`. Removing a model that is not installed does nothing. Refused while it downloads,
    /// and for the selected model while a dictation is active.
    pub fn remove(&self, id: &str) -> Result<(), ModelError> {
        let (entry, companion) = self.entry(id)?;
        let running = self.running()?;
        if running.contains_key(id) {
            return Err(ModelError::Downloading(id.into()));
        }
        let delete = || match fs::remove_file(self.final_path(&entry)) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(ModelError::Io(err)),
        };
        // The selected model and the companion are what a dictation uses.
        if companion || self.inner.config.get().model == id {
            self.inner
                .hub
                .while_idle(delete)
                .map_err(ModelError::Busy)??;
        } else {
            delete()?;
        }
        drop(running);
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
