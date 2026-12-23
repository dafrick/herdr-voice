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
use std::time::Duration;

use earful_proto::types::{
    ConfigPatch, ModelEntry, ModelProgress, ModelProgressState, Need, Session,
};
use tokio::sync::watch;

use crate::config::{ConfigError, Store};
use crate::events::Hub;
use crate::transcribe::{CheckedFile, FileId, file_id, file_id_of};
use catalogue::{Catalogue, Entry};
use download::{Cancel, DownloadError, Fetch};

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
    /// Its cancel, which also shuts its download's agent down (harden-dependency-use design 7).
    cancel: Arc<Cancel>,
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
    /// The last SHA-256 check of each model file, by model id: the file's identity then, and whether it matched.
    /// A file is hashed again only when its identity changes (harden-dependency-use design 3).
    checks: Mutex<HashMap<String, (FileId, bool)>>,
    /// One lock per model id, held while its file is hashed, so concurrent checks of one file (a warm-up and a
    /// dictation start) share one hash instead of reading a large file twice.
    hashing: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// How many model files were hashed (by a check or an install's check of an installed file), for tests.
    hashed: std::sync::atomic::AtomicU64,
    /// Held while the companion downloads, so two installs never write its partial file at once.
    vad_fetch: Mutex<()>,
}

/// Why a model file may not be loaded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unusable {
    /// It is not there, or not at its size.
    NotInstalled,
    /// It does not match its SHA-256: damaged, or changed since it was installed.
    Damaged,
    /// It could not be read to check it (not proven damaged, so the result is not kept).
    Unreadable(String),
}

/// The SHA-256 of the file at `path` and the identity of the file that was read: opened once, its identity taken
/// from the open file, and kept only if the path still names that file once the hash is done.
fn hash_checked(path: &Path, cancel: &AtomicBool) -> Result<(String, FileId), DownloadError> {
    let mut file = fs::File::open(path)?;
    let id = file_id_of(&file.metadata()?);
    let digest = download::hash_open(&mut file, cancel)?;
    if file_id(path) != Some(id) {
        return Err(DownloadError::Io(io::Error::other(
            "the file changed while it was checked",
        )));
    }
    Ok((digest, id))
}

/// The end of an install thread, in its `Drop`: the install leaves `running` and `active`, and when the thread
/// stopped before it published how the install ended (a panic), it is published for it: `installed` when the
/// install had committed, else `failed`, after its partial file is deleted.
struct Ended {
    models: Models,
    entry: Entry,
    /// Set once `installed`, `cancelled` or `failed` was published.
    published: bool,
}

impl Drop for Ended {
    fn drop(&mut self) {
        let inner = &self.models.inner;
        let committed = inner
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.entry.id)
            .is_some_and(|job| job.committed);
        if !self.published {
            if committed {
                self.models.publish(
                    &self.entry,
                    ModelProgressState::Installed,
                    self.entry.size_bytes,
                    None,
                );
            } else {
                let received = self.models.discard(&self.entry);
                self.models.publish(
                    &self.entry,
                    ModelProgressState::Failed,
                    received,
                    Some("the install stopped unexpectedly; try again".into()),
                );
            }
            self.models.refresh_needs();
        }
        inner.active.send_modify(|n| *n = n.saturating_sub(1));
    }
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
                checks: Mutex::new(HashMap::new()),
                hashing: Mutex::new(HashMap::new()),
                hashed: std::sync::atomic::AtomicU64::new(0),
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

    /// Whether `entry`'s file is there, has its size and matches its SHA-256, and if so the identity of the file
    /// that matched. whisper.cpp trusts the file it loads (a malformed one can overflow its buffers), so a model is
    /// checked before every load, not only after its download, and the transcriber loads it only while the file
    /// still has that identity ([`CheckedFile`]). The check is cached by the file's identity ([`file_id`]): it is
    /// hashed once per install, boot or change. Hashing a large model takes seconds, so call this on a blocking
    /// thread. A mismatch found here is published at once (`State.needs`).
    fn verified(&self, entry: &Entry) -> Result<FileId, Unusable> {
        let path = self.final_path(entry);
        if !self.is_installed(entry) {
            return Err(Unusable::NotInstalled);
        }
        let known = |id: FileId| {
            self.cached_check(entry, id)
                .map(|ok| if ok { Ok(id) } else { Err(Unusable::Damaged) })
        };
        if let Some(result) = file_id(&path).and_then(known) {
            return result;
        }
        // One hash per file at a time: whoever waited here finds the result in the cache.
        let lock = {
            let mut hashing = self.inner.hashing.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(hashing.entry(entry.id.clone()).or_default())
        };
        let _one = lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(result) = file_id(&path).and_then(known) {
            return result;
        }
        self.inner.hashed.fetch_add(1, Ordering::Relaxed);
        let (digest, id) = hash_checked(&path, &AtomicBool::new(false))
            .map_err(|e| Unusable::Unreadable(e.to_string()))?;
        let ok = digest.eq_ignore_ascii_case(&entry.sha256);
        self.remember(entry, id, ok);
        if ok {
            Ok(id)
        } else {
            self.refresh_needs();
            Err(Unusable::Damaged)
        }
    }

    /// Records the check of `entry`'s file with identity `id`.
    fn remember(&self, entry: &Entry, id: FileId, ok: bool) {
        if let Ok(mut checks) = self.inner.checks.lock() {
            checks.insert(entry.id.clone(), (id, ok));
        }
    }

    /// Records that `entry`'s file, as it is now, is the one just hashed and placed by an install, so it is not
    /// hashed again before its first use.
    fn seed(&self, entry: &Entry) {
        if let Some(id) = file_id(&self.final_path(entry)) {
            self.remember(entry, id, true);
        }
    }

    /// The cached result of `entry`'s check, if its file is still the one checked.
    fn cached_check(&self, entry: &Entry, id: FileId) -> Option<bool> {
        let checks = self.inner.checks.lock().ok()?;
        checks
            .get(&entry.id)
            .and_then(|&(checked, ok)| (checked == id).then_some(ok))
    }

    /// Whether `entry`'s file is installed as far as is known without hashing: its size matches, and a check of
    /// this very file, if one was made, matched. For listings and `State.needs`, which run on the runtime.
    fn installed_unhashed(&self, entry: &Entry) -> bool {
        let path = self.final_path(entry);
        self.is_installed(entry)
            && file_id(&path).is_none_or(|id| self.cached_check(entry, id) != Some(false))
    }

    /// The hub this publishes to.
    #[cfg(test)]
    pub(crate) fn hub(&self) -> Hub {
        self.inner.hub.clone()
    }

    /// Checks the selected model and the voice activity model on a thread of its own, so the first dictation does
    /// not wait for their hash, then refreshes `State.needs`.
    pub fn warm(&self) {
        let models = self.clone();
        let _ = std::thread::Builder::new()
            .name("earful-model-check".into())
            .spawn(move || {
                models.selected_path();
                models.vad_path();
                models.refresh_needs();
            });
    }

    /// How many model files were hashed so far.
    #[cfg(test)]
    pub(crate) fn hashed(&self) -> u64 {
        self.inner.hashed.load(Ordering::Relaxed)
    }

    /// Whether the voice activity file is there and matches its SHA-256 (see [`Models::verified`]); a corrupt one
    /// counts as missing and is reinstalled. It hashes on a miss, so only blocking threads call it.
    fn vad_verified(&self, vad: &Entry) -> bool {
        self.verified(vad).is_ok()
    }

    /// The installs that run. A panic while it was held (in an install thread) leaves the map consistent, as it
    /// is changed only by single inserts and removes, so a poisoned lock is taken anyway: one panic must not stop
    /// every later install, cancel and remove.
    fn running(&self) -> MutexGuard<'_, HashMap<String, Running>> {
        self.inner.running.lock().unwrap_or_else(|e| e.into_inner())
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

    /// The installed file of model `id`, checked against its SHA-256 ([`Models::verified`]): what the transcriber
    /// may load. It may hash the file, so call it on a blocking thread.
    pub fn checked(&self, id: &str) -> Result<CheckedFile, Unusable> {
        let entry = self.catalogue().get(id).ok_or(Unusable::NotInstalled)?;
        let checked = self.verified(entry)?;
        Ok(CheckedFile::new(self.final_path(entry), checked).with_cpu_only(entry.cpu_only))
    }

    /// The installed file of model `id`, if it is installed and matches its SHA-256.
    pub fn path(&self, id: &str) -> Option<PathBuf> {
        self.checked(id).ok().map(|c| c.path)
    }

    /// The installed file of the model the config selects: what the transcriber loads. `None` means the
    /// dictation must fail with `error_model`.
    pub fn selected_path(&self) -> Option<PathBuf> {
        self.path(&self.inner.config.get().model)
    }

    /// The voice activity model, checked; `None` when the catalogue has none.
    pub fn checked_vad(&self) -> Option<Result<CheckedFile, Unusable>> {
        let vad = self.catalogue().vad()?;
        Some(
            self.verified(vad)
                .map(|checked| CheckedFile::new(self.final_path(vad), checked)),
        )
    }

    /// The installed voice activity model, if the catalogue has one and it is installed.
    pub fn vad_path(&self) -> Option<PathBuf> {
        self.checked_vad()?.ok().map(|c| c.path)
    }

    /// Whether everything a dictation needs is installed: the selected model and, when the catalogue has one, the
    /// voice activity model.
    fn ready(&self) -> bool {
        let selected = self.inner.config.get().model;
        self.catalogue()
            .get(&selected)
            .is_some_and(|entry| self.installed_unhashed(entry))
            && self
                .catalogue()
                .vad()
                .is_none_or(|vad| self.installed_unhashed(vad))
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
                installed: self.installed_unhashed(entry),
                selected: entry.id == selected,
                companion: false,
                cpu_only: entry.cpu_only,
            })
            .collect();
        if let Some(vad) = self.catalogue().vad() {
            list.push(ModelEntry {
                id: vad.id.clone(),
                size_bytes: vad.size_bytes,
                english_only: false,
                installed: self.installed_unhashed(vad),
                selected: false,
                companion: true,
                cpu_only: false,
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
        for job in self.running().values().filter(|j| !j.committed) {
            job.cancel.cancel();
        }
    }

    /// Deletes the `*.partial` files in the models folder: what a service that stopped or crashed during a download
    /// left. Called when the service starts, before any install runs.
    pub fn remove_partials(&self) {
        let Ok(entries) = fs::read_dir(&self.inner.dir) else {
            return;
        };
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().ends_with(".partial") {
                let _ = fs::remove_file(entry.path());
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
        let cancel = Arc::new(Cancel::default());
        {
            let mut running = self.running();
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
                // However the thread ends, a panic in ureq, rustls or Earful included, the install leaves
                // `running` and `active`, and its subscribers hear how it ended.
                let mut guard = Ended {
                    models: models.clone(),
                    entry: entry.clone(),
                    published: false,
                };
                let end = if companion {
                    models.run_companion(&entry, &cancel)
                } else {
                    models.run_install(&entry, &cancel)
                };
                models.running().remove(&entry.id);
                models.refresh_needs();
                guard.published = true;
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
            });
        if let Err(err) = spawned {
            self.running().remove(id);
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
    fn run_companion(&self, entry: &Entry, cancel: &Cancel) -> End {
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
        let mut running = self.running();
        if cancel.load(Ordering::Relaxed) {
            return Err(());
        }
        if let Some(job) = running.get_mut(&entry.id) {
            job.committed = true;
        }
        let placed = place(&self.partial_path(entry), &self.final_path(entry));
        if placed.is_ok() {
            self.seed(entry);
        }
        Ok(placed)
    }

    fn run_install(&self, entry: &Entry, cancel: &Cancel) -> End {
        let ended = |err: DownloadError, received: u64| match err {
            DownloadError::Cancelled => End::Cancelled(received),
            err => End::Failed(err.to_string(), received),
        };
        let one_at_a_time = self.inner.vad_fetch.lock();
        if let Some(vad) = self.catalogue().vad().cloned()
            && !self.vad_verified(&vad)
        {
            let fetched = self.fetch(&vad, cancel, &mut |_| {}).and_then(|()| {
                place(&self.partial_path(&vad), &self.final_path(&vad))
                    .map_err(DownloadError::Io)?;
                self.seed(&vad);
                Ok(())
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
            self.inner.hashed.fetch_add(1, Ordering::Relaxed);
            match hash_checked(&self.final_path(entry), cancel) {
                Ok((sum, id)) if sum == entry.sha256 => {
                    self.remember(entry, id, true);
                    true
                }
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
                Ok(Some(Ok(()))) => {
                    #[cfg(feature = "test-mode")]
                    self.inner.fetch.panic_if(download::PanicAt::AfterCommit);
                    return End::Installed;
                }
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
        let mut running = self.running();
        if cancel.load(Ordering::Relaxed) {
            return Err(());
        }
        #[cfg(feature = "test-mode")]
        self.inner.fetch.panic_if(download::PanicAt::InCommit);
        let done = self.inner.hub.while_idle(|| {
            if !installed {
                place(&self.partial_path(entry), &self.final_path(entry))?;
                // The download was hashed as it arrived; the rename gave the file its last identity.
                self.seed(entry);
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
        cancel: &Cancel,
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
        let running = self.running();
        Ok(match running.get(id) {
            Some(job) if !job.committed => {
                job.cancel.cancel();
                true
            }
            _ => false,
        })
    }

    /// Deletes model `id`. Removing a model that is not installed does nothing. Refused while it downloads,
    /// and for the selected model while a dictation is active.
    pub fn remove(&self, id: &str) -> Result<(), ModelError> {
        let (entry, companion) = self.entry(id)?;
        let running = self.running();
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

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn entry(id: &str, bytes: &[u8]) -> Entry {
        Entry {
            id: id.into(),
            file: format!("ggml-{id}.bin"),
            url: format!("https://127.0.0.1/{id}"),
            sha256: Sha256::digest(bytes)
                .iter()
                .map(|x| format!("{x:02x}"))
                .collect(),
            size_bytes: bytes.len() as u64,
            english_only: false,
            cpu_only: false,
        }
    }

    /// A CPU-only model's checked file says so, so the engine keeps it off the GPU, and `models.list` says so too;
    /// another model's does not.
    #[test]
    fn a_cpu_only_model_is_checked_and_listed_as_cpu_only() {
        let tmp = tempfile::Builder::new()
            .prefix("models-unit-")
            .tempdir()
            .unwrap();
        let big = Entry {
            cpu_only: true,
            ..entry("big", b"bbbb")
        };
        let catalogue = Catalogue::new(vec![entry("w", b"wwww"), big]).with_vad(entry("v", b"vvv"));
        let mut config = crate::config::defaults();
        config.model = "big".into();
        let store = Store::new(config, None, catalogue);
        let models = Models::new(
            tmp.path().to_path_buf(),
            Fetch::default(),
            Hub::default(),
            store,
        );
        std::fs::write(tmp.path().join("ggml-w.bin"), b"wwww").unwrap();
        std::fs::write(tmp.path().join("ggml-big.bin"), b"bbbb").unwrap();
        assert!(models.checked("big").unwrap().cpu_only());
        assert!(!models.checked("w").unwrap().cpu_only());
        let list = models.list();
        let listed = |id: &str| list.iter().find(|m| m.id == id).unwrap().cpu_only;
        assert!(listed("big"));
        assert!(!listed("w"));
        assert!(!listed("v"), "the voice activity model is not CPU-only");
    }

    /// Models with Whisper model `w` (`wwww`) and voice activity model `v` (`vvv`), in a folder of their own.
    fn models() -> (tempfile::TempDir, Models) {
        let catalogue = Catalogue::new(vec![entry("w", b"wwww")]).with_vad(entry("v", b"vvv"));
        let tmp = tempfile::Builder::new()
            .prefix("models-unit-")
            .tempdir()
            .unwrap();
        let mut config = crate::config::defaults();
        config.model = "w".into();
        let store = Store::new(config, None, catalogue);
        let models = Models::new(
            tmp.path().to_path_buf(),
            Fetch::default(),
            Hub::default(),
            store,
        );
        (tmp, models)
    }

    fn running(models: &Models, id: &str) {
        models.inner.running.lock().unwrap().insert(
            id.into(),
            Running {
                cancel: Arc::default(),
                committed: false,
            },
        );
    }

    #[test]
    fn a_download_placed_by_an_install_is_not_hashed_again() {
        // harden-dependency-use design 3: the install hashed the download as it arrived; its first check after
        // the install comes from the cache.
        let (tmp, models) = models();
        let (w, v) = (entry("w", b"wwww"), entry("v", b"vvv"));
        std::fs::write(tmp.path().join("ggml-w.bin.partial"), b"wwww").unwrap();
        std::fs::write(tmp.path().join("ggml-v.bin.partial"), b"vvv").unwrap();
        running(&models, "w");
        running(&models, "v");
        let cancel = AtomicBool::new(false);
        assert!(matches!(
            models.commit(&w, &cancel, false),
            Ok(Some(Ok(())))
        ));
        assert!(matches!(models.commit_companion(&v, &cancel), Ok(Ok(()))));
        assert!(models.checked("w").is_ok());
        assert!(models.checked_vad().unwrap().is_ok());
        assert_eq!(models.hashed(), 0, "an installed download was hashed again");
    }

    #[test]
    fn an_install_of_an_installed_model_hashes_it_once() {
        let (tmp, models) = models();
        std::fs::write(tmp.path().join("ggml-w.bin"), b"wwww").unwrap();
        std::fs::write(tmp.path().join("ggml-v.bin"), b"vvv").unwrap();
        // The companion's check before the install, then the model's own.
        let end = models.run_install(&entry("w", b"wwww"), &download::Cancel::default());
        assert!(matches!(end, End::Installed));
        assert!(models.checked("w").is_ok());
        assert!(models.checked_vad().unwrap().is_ok());
        assert_eq!(models.hashed(), 2, "a file was hashed more than once");
    }

    #[test]
    fn a_damaged_model_found_at_a_start_is_published() {
        let (tmp, models) = models();
        let hub = models.hub();
        std::fs::write(tmp.path().join("ggml-w.bin"), b"wwwx").unwrap();
        std::fs::write(tmp.path().join("ggml-v.bin"), b"vvv").unwrap();
        models.refresh_needs();
        assert!(
            hub.state().needs.is_empty(),
            "unchecked, it looks installed"
        );
        assert_eq!(models.checked("w"), Err(Unusable::Damaged));
        assert_eq!(hub.state().needs, vec![Need::Model]);
    }

    #[test]
    fn a_file_that_cannot_be_read_is_not_remembered_as_damaged() {
        // A regular file that opens but cannot be read, for root too: this process's own memory at offset 0,
        // which is never mapped (reads fail with EIO). Its size is 0, so the catalogue entry is empty.
        let (tmp, models) = models();
        let empty = entry("z", b"");
        std::os::unix::fs::symlink("/proc/self/mem", tmp.path().join(&empty.file)).unwrap();
        assert!(
            models.is_installed(&empty),
            "the test file does not look installed"
        );
        assert!(
            matches!(models.verified(&empty), Err(Unusable::Unreadable(_))),
            "the read did not fail"
        );
        assert!(
            models.inner.checks.lock().unwrap().is_empty(),
            "a read error was kept as a mismatch"
        );
    }

    #[test]
    fn concurrent_checks_of_one_file_hash_it_once() {
        let (tmp, models) = models();
        // Large enough that the threads overlap.
        let big = vec![b'w'; 32 << 20];
        let catalogue_entry = entry("w", &big);
        std::fs::write(tmp.path().join("ggml-w.bin"), &big).unwrap();
        let threads: Vec<_> = (0..4)
            .map(|_| {
                let (models, e) = (models.clone(), catalogue_entry.clone());
                std::thread::spawn(move || models.verified(&e))
            })
            .collect();
        let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert!(results.iter().all(|r| r.is_ok()), "{results:?}");
        assert_eq!(models.hashed(), 1, "one file was hashed by several checks");
    }
}
