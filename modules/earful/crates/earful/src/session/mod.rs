//! The session engine (ADR 0015, design 3 and 13, dictation-session spec): `dictation.*` and `result.*`.
//!
//! One dictation at a time in this change, but described as a list (`State.sessions`). Each session is a task
//! that drives the stages (capture → transcribe → replace → deliver) and moves through
//! `starting → recording → transcribing → delivering`, ending with an [`Outcome`] in `State.last_outcome`:
//!
//! ```text
//! start ─► starting ──first audio──► recording ──finish / limit / mic lost──► transcribing ──► delivering ─► ended
//!             │  └──── mic error ────► ended (error_no_mic, error_mic)          │  └─ no speech, model error ─► ended
//!             └────────── cancel (also --now) ─────────────────────────────────┴──► ended (cancelled)
//! ```
//!
//! The engine owns its state; the server only routes calls to it. Live state goes out through the [`Hub`];
//! the only file is `last.json` ([`last`]).

pub mod last;
mod quiet;
mod release;
mod run;

pub use release::RELEASE_WAIT;
#[cfg(feature = "test-mode")]
pub mod testmode;
pub mod time;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use earful_proto::errors::{ErrorCode, ErrorData};
use earful_proto::types::{
    Config, CopyVariant, Delivery, Device, DevicesMonitorParams, DevicesMonitorResult,
    DictationResult, DictationStartParams, DictationStartResult, Empty, MONITOR_MAX_DEVICES,
    MONITOR_MAX_S, ResultCopyParams, ResultDeliverParams, Session, SessionState, Sink as SinkKind,
    State, Target,
};
use tokio::sync::{mpsc, watch};

use crate::audio::{AudioSource, CpalSource, DeviceChoice, DeviceTest};
use crate::events::{ClientConnection, ConnectionId, Hub};
use crate::jsonrpc::{self, INVALID_PARAMS, RpcError};
use crate::models::{Models, Unusable};
use crate::server::Stop;
use crate::sink::{CheckError, Clipboard, DeliverOptions, Sinks, SystemClipboard};
use crate::transcribe::{
    CheckedFile, Request, TranscribeError, Transcriber, Transcript, WhisperTranscriber,
};

pub use last::{LAST_FILE, LastStore};

/// Finds the model files the config selects, checked; an error when one is not installed or fails its check (a
/// start then fails with `error_model`).
pub type ModelResolver = Arc<dyn Fn(&Config) -> Result<ModelFiles, Unusable> + Send + Sync>;

/// The files a dictation transcribes with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelFiles {
    /// The selected Whisper model, as checked.
    pub whisper: CheckedFile,
    /// The voice activity model (`Models::vad_path()`). `None` only when the catalogue has no VAD entry (test
    /// catalogues; `Catalogue::builtin` always has one, which a test checks): a test build then asks for none
    /// ([`Vad::Off`](crate::transcribe::Vad::Off)) and the energy gate alone decides; a release build refuses
    /// the start with `error_model`.
    pub vad: Option<CheckedFile>,
}

impl ModelFiles {
    /// A Whisper model and no VAD model (as from a catalogue without one). Test and test-mode builds only.
    #[cfg(any(test, feature = "test-mode"))]
    pub fn whisper(path: impl Into<PathBuf>) -> ModelFiles {
        ModelFiles {
            whisper: CheckedFile::unchecked(path),
            vad: None,
        }
    }
}

/// Whether a dictation may run without a voice activity model (the energy gate alone): only in test and test-mode
/// builds, whose catalogues may have no VAD entry. A release build refuses such a start with `error_model`, so a
/// resolver or catalogue that lost the companion can never quietly drop the VAD (design 6, design 18).
const VAD_OFF_ALLOWED: bool = cfg!(any(test, feature = "test-mode"));

/// The VAD a dictation's requests use: the resolved file, or none when `off_allowed`; `None` refuses the start.
fn request_vad(vad: Option<CheckedFile>, off_allowed: bool) -> Option<crate::transcribe::Vad> {
    match vad {
        Some(file) => Some(crate::transcribe::Vad::File(file)),
        None => off_allowed.then_some(crate::transcribe::Vad::Off),
    }
}

/// Reads the current settings; the engine reads them at every start.
pub type ConfigSource = Arc<dyn Fn() -> Config + Send + Sync>;

/// What the engine records from, transcribes with and delivers to.
#[derive(Clone)]
pub struct Deps {
    /// The microphone (or a test source).
    pub audio: Arc<dyn AudioSource>,
    /// Whisper (or scripted results).
    pub transcriber: Arc<dyn Transcriber>,
    /// The clipboard behind `result.copy`.
    pub clipboard: Arc<dyn Clipboard>,
    /// The sinks of this build.
    pub sinks: Arc<Sinks>,
    /// Where the selected model's file is; `None` uses the service's models ([`installed_model`]).
    pub model: Option<ModelResolver>,
    /// The runtime folder, for `last.json`; `None` keeps the last result in memory.
    pub runtime_dir: Option<PathBuf>,
}

impl std::fmt::Debug for Deps {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Deps")
            .field("sinks", &self.sinks.available())
            .field("runtime_dir", &self.runtime_dir)
            .finish_non_exhaustive()
    }
}

impl Deps {
    /// The real machine: the microphone through cpal, Whisper (started on first use), the system clipboard and
    /// this build's sinks, the service's models, and `last.json` in `runtime_dir`.
    pub fn system(runtime_dir: Option<PathBuf>) -> Deps {
        let clipboard: Arc<dyn Clipboard> = Arc::new(SystemClipboard::new(runtime_dir.clone()));
        Deps {
            audio: Arc::new(CpalSource::new()),
            transcriber: Arc::new(LazyWhisper::default()),
            sinks: Arc::new(Sinks::new(Arc::clone(&clipboard))),
            clipboard,
            model: None,
            runtime_dir,
        }
    }
}

/// The model a dictation uses: the selected Whisper model, when it and the voice activity model the catalogue
/// names are installed and pass their check (the same rule as `State.needs`), with the identities that passed;
/// not installed without a models folder.
pub fn installed_model(models: Option<Models>, store: crate::config::Store) -> ModelResolver {
    Arc::new(move |config: &Config| {
        let models = models.as_ref().ok_or(Unusable::NotInstalled)?;
        // The setting passed in, not a second read of the store, so the file belongs to the model the caller
        // compares against.
        let whisper = models.checked(&config.model)?;
        let vad = models.checked_vad().transpose()?;
        let needs_vad = store.catalogue().vad().is_some();
        if needs_vad && vad.is_none() {
            return Err(Unusable::NotInstalled);
        }
        Ok(ModelFiles { whisper, vad })
    })
}

/// Why a start cannot use model `id`, and what to do.
fn unusable_message(id: &str, why: &Unusable) -> String {
    match why {
        Unusable::NotInstalled => {
            format!("model {id} is not ready; install it with `earful models install {id}`")
        }
        Unusable::Damaged => format!(
            "model {id} is damaged or changed since it was installed; reinstall it with `earful models install {id}`"
        ),
        Unusable::Unreadable(err) => format!(
            "model {id} cannot be read ({err}); check the file, or reinstall it with `earful models install {id}`"
        ),
    }
}

/// Whisper, started when first needed, so a service that never dictates starts no worker thread.
#[derive(Default)]
struct LazyWhisper(OnceLock<Result<WhisperTranscriber, TranscribeError>>);

impl LazyWhisper {
    fn get(&self) -> &Result<WhisperTranscriber, TranscribeError> {
        self.0.get_or_init(WhisperTranscriber::new)
    }
}

impl Transcriber for LazyWhisper {
    fn preload(&self, model: &CheckedFile) {
        if let Ok(t) = self.get() {
            t.preload(model);
        }
    }

    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError> {
        match self.get() {
            Ok(t) => t.transcribe(request),
            Err(e) => Err(e.clone()),
        }
    }
}

/// What a client asks of a running session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Command {
    Finish,
    Cancel,
}

/// The session that is active, while it is.
struct Active {
    id: String,
    owner: String,
    target_label: String,
    commands: mpsc::UnboundedSender<Command>,
    /// Milliseconds recorded so far, for `dictation.status`.
    recorded_ms: Arc<AtomicU64>,
}

/// A device test that runs (`devices.monitor`), and the connection it reports to.
struct Testing {
    owner: ConnectionId,
    id: String,
    _test: DeviceTest,
    #[cfg(test)]
    _panic: Option<tests_support::PanicOnDrop>,
}

/// Faults the unit tests inject into device tests.
#[cfg(test)]
#[derive(Debug, Default)]
pub(super) struct DeviceHooks {
    /// Dropping the next test panics, as a device guard that panics would.
    pub panic_on_drop: bool,
    /// The next test's time limit instead of `MONITOR_MAX_S`.
    pub limit: Option<std::time::Duration>,
    /// A release that turns up between the next test's wait for releases and its open, as one of a dictation
    /// started and cancelled meanwhile would.
    pending_after_wait: Option<Arc<release::Release>>,
}

#[cfg(test)]
mod tests_support {
    #[derive(Debug)]
    pub struct PanicOnDrop;

    impl Drop for PanicOnDrop {
        fn drop(&mut self) {
            panic!("a device guard failed while closing");
        }
    }
}

struct Inner {
    hub: Hub,
    deps: Deps,
    model: ModelResolver,
    config: ConfigSource,
    last: LastStore,
    active: Mutex<Option<Active>>,
    /// At most one device test at a time; never while a dictation is active (it needs the microphone).
    testing: Mutex<Option<Testing>>,
    /// Serializes `devices.monitor` calls, so one test's devices are closed before the next one's open.
    monitor_lock: tokio::sync::Mutex<()>,
    /// The microphone a cancelled session is still releasing: the next start or device test waits for it.
    releasing: Mutex<Option<Arc<release::Release>>>,
    /// Test hook: how long to wait for a pending release, in place of [`release::RELEASE_WAIT`].
    #[cfg(test)]
    release_wait: Mutex<Option<std::time::Duration>>,
    #[cfg(test)]
    device_hooks: Mutex<DeviceHooks>,
    #[cfg(test)]
    hooks: Mutex<run::TestHooks>,
}

/// Ends a connection's device test when the connection goes ([`Engine::device_test_guard`]).
pub struct DeviceTestGuard {
    inner: std::sync::Weak<Inner>,
    owner: ConnectionId,
}

impl Drop for DeviceTestGuard {
    fn drop(&mut self) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let test = {
            let mut testing = inner.testing.lock().unwrap_or_else(|e| e.into_inner());
            if testing.as_ref().is_some_and(|t| t.owner == self.owner) {
                testing.take()
            } else {
                None
            }
        };
        // Closing the devices joins the test's thread: off the async runtime when there is one.
        if let Some(test) = test {
            match tokio::runtime::Handle::try_current() {
                Ok(rt) => drop(rt.spawn_blocking(move || drop(test))),
                Err(_) => drop(test),
            }
        }
    }
}

impl Inner {
    /// Hands the microphone `device` to a pending release: the next start or device test waits for it.
    fn releasing(&self, release: Arc<release::Release>) {
        *self.releasing.lock().unwrap_or_else(|e| e.into_inner()) = Some(release);
    }

    /// Whether a release of the microphone is still pending. Does not block.
    fn release_pending(&self) -> bool {
        self.releasing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|r| !r.is_done())
    }

    /// Waits for a pending release of the microphone, at most [`release::RELEASE_WAIT`]. Blocks. Fails with the
    /// device's name when it is still being released.
    fn wait_for_release(&self) -> Result<(), String> {
        let pending = self
            .releasing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let Some(release) = pending else {
            return Ok(());
        };
        #[cfg(test)]
        let limit = self
            .release_wait
            .lock()
            .unwrap()
            .unwrap_or(release::RELEASE_WAIT);
        #[cfg(not(test))]
        let limit = release::RELEASE_WAIT;
        if !release.wait(limit) {
            return Err(release.device().to_owned());
        }
        let mut slot = self.releasing.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|r| Arc::ptr_eq(r, &release)) {
            *slot = None;
        }
        Ok(())
    }
}

/// The session engine. Cheap to clone.
#[derive(Clone)]
pub struct Engine {
    inner: Arc<Inner>,
}

/// A protocol error with a detail.
fn protocol_error(code: ErrorCode, detail: impl Into<String>) -> RpcError {
    let mut data = ErrorData::new(code);
    data.detail = Some(detail.into());
    RpcError::protocol(data)
}

fn internal(why: impl std::fmt::Display) -> RpcError {
    RpcError::standard(jsonrpc::INTERNAL_ERROR, format!("Internal error: {why}"))
}

fn check_error(err: CheckError, sink: SinkKind) -> RpcError {
    let name = sink_name(sink);
    match err {
        CheckError::MissingTarget => RpcError::standard(
            INVALID_PARAMS,
            format!("Invalid params: sink {name} needs a target"),
        ),
        CheckError::InvalidTarget => RpcError::standard(
            INVALID_PARAMS,
            format!("Invalid params: not a valid target for sink {name}"),
        ),
        CheckError::TargetNotFound => protocol_error(
            ErrorCode::TargetNotFound,
            "the target does not exist or cannot be reached",
        ),
        CheckError::SinkUnavailable => protocol_error(
            ErrorCode::SinkUnavailable,
            format!("this Earful cannot deliver to sink {name}"),
        ),
    }
}

fn sink_name(sink: SinkKind) -> String {
    serde_json::to_value(sink)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_else(|| "unknown".into())
}

/// `Session.target_label`: the terminal (with its machine), `clipboard`, or the client for `return`.
fn target_label(sink: SinkKind, target: Option<&Target>, owner: &str) -> String {
    match (sink, target) {
        (SinkKind::HerdrTerminal, Some(t)) => match &t.machine {
            Some(machine) => format!("{machine}/{}", t.terminal),
            None => t.terminal.clone(),
        },
        (SinkKind::Return, _) => owner.to_string(),
        (sink, _) => sink_name(sink),
    }
}

fn new_id() -> Result<String, RpcError> {
    random_id("d")
}

/// A random id with `prefix`: `d-…` for a dictation, `t-…` for a device test.
fn random_id(prefix: &str) -> Result<String, RpcError> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(internal)?;
    Ok(format!(
        "{prefix}-{}",
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    ))
}

/// Runs a blocking call on a blocking thread.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, RpcError> {
    tokio::task::spawn_blocking(f).await.map_err(internal)
}

impl Engine {
    /// An engine publishing to `hub`. It cancels its session when `stopping` turns to [`Stop::Now`]. Call from
    /// inside a Tokio runtime.
    pub fn new(
        hub: Hub,
        deps: Deps,
        model: ModelResolver,
        config: ConfigSource,
        mut stopping: watch::Receiver<Stop>,
    ) -> Engine {
        let last = LastStore::new(deps.runtime_dir.clone());
        let engine = Engine {
            inner: Arc::new(Inner {
                hub,
                deps,
                model,
                config,
                last,
                active: Mutex::new(None),
                testing: Mutex::new(None),
                monitor_lock: tokio::sync::Mutex::new(()),
                releasing: Mutex::new(None),
                #[cfg(test)]
                release_wait: Mutex::default(),
                #[cfg(test)]
                device_hooks: Mutex::default(),
                #[cfg(test)]
                hooks: Mutex::default(),
            }),
        };
        let weak = Arc::downgrade(&engine.inner);
        tokio::spawn(async move {
            loop {
                if *stopping.borrow_and_update() == Stop::Now
                    && let Some(inner) = weak.upgrade()
                {
                    Engine { inner }.cancel_all();
                }
                if stopping.changed().await.is_err() {
                    return;
                }
            }
        });
        engine
    }

    /// The clipboard behind `result.copy` and the clipboard sink.
    pub fn clipboard(&self) -> Arc<dyn Clipboard> {
        Arc::clone(&self.inner.deps.clipboard)
    }

    /// The sinks `hello` reports.
    pub fn sinks(&self) -> Vec<SinkKind> {
        self.inner.deps.sinks.available()
    }

    /// Gives the transcriber what to call at the GPU fallback ([`Transcriber::on_gpu_fallback`]).
    pub fn on_gpu_fallback(&self, hook: crate::transcribe::FallbackHook) {
        self.inner.deps.transcriber.on_gpu_fallback(hook);
    }

    /// What the transcriber says the Whisper model runs on, if it knows ([`Transcriber::backend`]).
    pub fn backend(&self) -> Option<earful_proto::types::Backend> {
        self.inner.deps.transcriber.backend()
    }

    fn active(&self) -> std::sync::MutexGuard<'_, Option<Active>> {
        self.inner.active.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `busy`, naming the active dictation's owner and target, when one is active.
    fn busy(active: &Option<Active>) -> Option<RpcError> {
        let a = active.as_ref()?;
        let mut data = ErrorData::new(ErrorCode::Busy);
        data.owner = Some(a.owner.clone());
        data.target_label = Some(a.target_label.clone());
        data.detail = Some(format!(
            "{} is dictating to {}; finish or cancel that dictation first",
            a.owner, a.target_label
        ));
        Some(RpcError::protocol(data))
    }

    /// `dictation.start`: checks the sink and target, then starts a session owned by `owner` and returns its
    /// id at once. Recording itself starts in the session's task, so microphone errors end the session with
    /// an outcome rather than failing the call.
    pub async fn start(
        &self,
        owner: &ClientConnection,
        params: DictationStartParams,
    ) -> Result<DictationStartResult, RpcError> {
        let range = crate::config::LIMIT_S;
        if let Some(limit) = params.limit_s
            && !range.contains(&limit)
        {
            return Err(RpcError::standard(
                INVALID_PARAMS,
                format!(
                    "Invalid params: limit_s must be from {} to {}",
                    range.start(),
                    range.end()
                ),
            ));
        }
        if let Some(busy) = Self::busy(&self.active()) {
            return Err(busy);
        }
        let sinks = Arc::clone(&self.inner.deps.sinks);
        let (kind, target) = (params.sink, params.target.clone());
        blocking(move || sinks.get(kind)?.check(target.as_ref()))
            .await?
            .map_err(|e| check_error(e, kind))?;
        let no_model = |config: &Config, why: &Unusable| {
            protocol_error(ErrorCode::ErrorModel, unusable_message(&config.model, why))
        };
        // The model is found (file checks, and the voice activity model's hash once per change) on a blocking
        // thread before the state lock; inside the lock only the setting it was found for is compared.
        let (config_source, resolver) = (
            Arc::clone(&self.inner.config),
            Arc::clone(&self.inner.model),
        );
        let (early, model) = blocking(move || {
            let config = config_source();
            let model = resolver(&config);
            (config, model)
        })
        .await?;
        let model = model.map_err(|why| no_model(&early, &why))?;
        let vad = request_vad(model.vad.clone(), VAD_OFF_ALLOWED)
            .ok_or_else(|| no_model(&early, &Unusable::NotInstalled))?;
        let id = new_id()?;
        let label = target_label(params.sink, params.target.as_ref(), &owner.client);
        let (commands, receiver) = mpsc::unbounded_channel();
        let recorded_ms = Arc::new(AtomicU64::new(0));
        // The session is added and its config read in one state change: `config.set` checks and writes under
        // the same lock (`Hub::while_idle`), so a dictation starts with the old settings or the new, never a mix.
        let mut started: Result<(Config, ModelFiles, u64), RpcError> = Err(internal("not started"));
        {
            let mut active = self.active();
            if let Some(busy) = Self::busy(&active) {
                return Err(busy);
            }
            self.inner.hub.update_state(|state| {
                if let Some(other) = state.sessions.first() {
                    let mut data = ErrorData::new(ErrorCode::Busy);
                    data.owner = Some(other.owner.clone());
                    data.target_label = Some(other.target_label.clone());
                    started = Err(RpcError::protocol(data));
                    return;
                }
                let config = (self.inner.config)();
                // Only the setting is compared here, not the file: one removed or replaced since the lookup fails
                // at transcription with `error_model`, as any unreadable model does.
                if config.model != early.model {
                    started = Err(protocol_error(
                        ErrorCode::ErrorModel,
                        format!(
                            "the model setting changed from {} to {} while the dictation started; start again",
                            early.model, config.model
                        ),
                    ));
                    return;
                }
                // The cap holds whatever the config says.
                let limit_s = params
                    .limit_s
                    .unwrap_or_else(|| config.limit_s.clamp(*range.start(), *range.end()));
                let limit_ms = u64::from(limit_s) * 1000;
                state.sessions.push(Session {
                    id: id.clone(),
                    state: SessionState::Starting,
                    owner: owner.client.clone(),
                    started_at: time::now(),
                    recorded_ms: 0,
                    limit_ms,
                    target_label: label.clone(),
                    device: config.device.clone(),
                });
                started = Ok((config, model.clone(), limit_ms));
            });
            if started.is_ok() {
                *active = Some(Active {
                    id: id.clone(),
                    owner: owner.client.clone(),
                    target_label: label,
                    commands,
                    recorded_ms: Arc::clone(&recorded_ms),
                });
            }
        }
        let (config, model, limit_ms) = started?;
        // The microphone is the dictation's: a device test ends first, closing its devices (its client gets a last
        // `event.devices` with `ended`). None can start now that the session is active. The session is already
        // published, so a failure while closing must not end this start: it would leave the engine busy for ever.
        let test = self.testing().take();
        if let Some(test) = test {
            let _ = blocking(move || drop(test)).await;
        }
        // Load the model while the person speaks, so a cold start loses no time (ADR 0007, design 3).
        self.inner.deps.transcriber.preload(&model.whisper);
        let spec = run::Spec {
            id: id.clone(),
            owner: owner.id,
            sink: params.sink,
            target: params.target,
            limit_ms,
            choice: DeviceChoice::from_config(&config.device),
            model: model.whisper,
            vad,
            language: crate::transcribe::Language::from_config(&config.language),
            vocabulary: config.vocabulary,
            rules: config.rules,
            recorded_ms,
            #[cfg(test)]
            hooks: std::mem::take(&mut *self.inner.hooks.lock().unwrap()),
        };
        let inner = Arc::clone(&self.inner);
        let task_id = id.clone();
        tokio::spawn(async move {
            // A session task that panics still ends its session, so the engine is not busy for ever.
            if tokio::spawn(run::run(Arc::clone(&inner), spec, receiver))
                .await
                .is_err()
            {
                run::abandon(&inner, &task_id);
            }
        });
        Ok(DictationStartResult { id })
    }

    fn command(&self, id: &str, command: Command) -> Result<Empty, RpcError> {
        let active = self.active();
        match active.as_ref() {
            Some(a) if a.id == id => {
                let _ = a.commands.send(command);
                Ok(Empty {})
            }
            _ => Err(protocol_error(
                ErrorCode::SessionNotFound,
                format!("no active dictation has id {id}"),
            )),
        }
    }

    /// `dictation.finish`, from any client: stop recording, transcribe and deliver. Finishing a session that
    /// is already transcribing changes nothing.
    pub fn finish(&self, id: &str) -> Result<Empty, RpcError> {
        self.command(id, Command::Finish)
    }

    /// `dictation.cancel`, from any client: discard the session while it records or transcribes. Once it
    /// delivers, it is too late: the call succeeds and the text is delivered and kept as usual, so a client
    /// learns what happened from the outcome (the CLI says so).
    pub fn cancel(&self, id: &str) -> Result<Empty, RpcError> {
        self.command(id, Command::Cancel)
    }

    /// Cancels the active session, if any (`service.stop --now`).
    pub fn cancel_all(&self) {
        if let Some(a) = self.active().as_ref() {
            let _ = a.commands.send(Command::Cancel);
        }
    }

    /// `dictation.status`: the state, with the recorded time of a recording session as of now.
    pub fn status(&self) -> State {
        let active = self.active();
        let mut state = self.inner.hub.state();
        if let Some(a) = active.as_ref() {
            for s in &mut state.sessions {
                if s.id == a.id && s.state == SessionState::Recording {
                    s.recorded_ms = a.recorded_ms.load(Ordering::Relaxed);
                }
            }
        }
        state
    }

    /// `devices.list`.
    pub async fn devices(&self) -> Result<Vec<Device>, RpcError> {
        let audio = Arc::clone(&self.inner.deps.audio);
        Ok(blocking(move || audio.devices()).await?.unwrap_or_default())
    }

    fn testing(&self) -> std::sync::MutexGuard<'_, Option<Testing>> {
        self.inner.testing.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `devices.monitor`: tests `params.devices` (every listed device when absent; at most
    /// [`MONITOR_MAX_DEVICES`]) for [`MONITOR_MAX_S`] seconds, sending their levels to `owner` only, with the
    /// returned test id. Replaces a test already running, whoever started it; `busy` while a dictation is active.
    /// Calls are serialized, so a device is never opened by two tests at once. Nothing is recorded (ADR 0013).
    pub async fn test_devices(
        &self,
        owner: ConnectionId,
        params: DevicesMonitorParams,
    ) -> Result<DevicesMonitorResult, RpcError> {
        if params.devices.as_ref().is_some_and(Vec::is_empty) {
            return Err(RpcError::standard(
                INVALID_PARAMS,
                "Invalid params: devices must name at least one device, or be left out to test all of them",
            ));
        }
        let _serial = self.inner.monitor_lock.lock().await;
        if let Some(busy) = Self::busy(&self.active()) {
            return Err(busy);
        }
        // Names the source does not list are reported, never opened (a source falls back to the default).
        let audio = Arc::clone(&self.inner.deps.audio);
        let listed: Option<Vec<String>> = blocking(move || audio.devices())
            .await?
            .ok()
            .map(|d| d.into_iter().map(|d| d.name).collect());
        let asked = match params.devices {
            Some(names) => names,
            None => listed.clone().unwrap_or_default(),
        };
        let mut names: Vec<String> = Vec::new();
        for name in asked {
            if !names.contains(&name) && names.len() < MONITOR_MAX_DEVICES {
                names.push(name);
            }
        }
        // A test already running closes its devices first, so they are free to open again.
        self.stop_device_test(None).await?;
        // So does a cancelled dictation; past the wait, the microphone is not opened twice.
        let inner = Arc::clone(&self.inner);
        if blocking(move || inner.wait_for_release()).await?.is_err() {
            return Err(protocol_error(
                ErrorCode::Busy,
                "the microphone is still being released",
            ));
        }
        #[cfg(test)]
        if let Some(release) = self
            .inner
            .device_hooks
            .lock()
            .unwrap()
            .pending_after_wait
            .take()
        {
            self.inner.releasing(release);
        }
        let id = random_id("t")?;
        #[cfg(test)]
        let (limit, panic) = {
            let mut hooks = self.inner.device_hooks.lock().unwrap();
            let limit = hooks
                .limit
                .take()
                .unwrap_or(std::time::Duration::from_secs(MONITOR_MAX_S));
            (
                limit,
                std::mem::take(&mut hooks.panic_on_drop).then(|| tests_support::PanicOnDrop),
            )
        };
        #[cfg(not(test))]
        let limit = std::time::Duration::from_secs(MONITOR_MAX_S);
        let replaced = {
            let active = self.active();
            if let Some(busy) = Self::busy(&active) {
                return Err(busy);
            }
            // A dictation may have started and been cancelled since the wait: under the lock, no release is
            // pending when the test opens, as a release is registered only while a dictation is active.
            if self.inner.release_pending() {
                return Err(protocol_error(
                    ErrorCode::Busy,
                    "the microphone is still being released",
                ));
            }
            let hub = self.inner.hub.clone();
            // At its end (the limit, or being closed) the test leaves the slot, if it is still the one there.
            let weak = Arc::downgrade(&self.inner);
            let runtime = tokio::runtime::Handle::current();
            let test_id = id.clone();
            let test = DeviceTest::start(
                Arc::clone(&self.inner.deps.audio),
                id.clone(),
                names,
                listed,
                limit,
                move |levels| {
                    let ended = levels.ended;
                    hub.publish_devices(owner, levels);
                    if ended && let Some(inner) = weak.upgrade() {
                        let test_id = test_id.clone();
                        // Off this thread: dropping the test joins it.
                        drop(runtime.spawn_blocking(move || {
                            let mut testing =
                                inner.testing.lock().unwrap_or_else(|e| e.into_inner());
                            let done = if testing.as_ref().is_some_and(|t| t.id == test_id) {
                                testing.take()
                            } else {
                                None
                            };
                            drop(testing);
                            drop(done);
                        }));
                    }
                },
            )
            .map_err(internal)?;
            // Set under the session lock, so a dictation that starts next finds it and ends it.
            self.testing().replace(Testing {
                owner,
                id: id.clone(),
                _test: test,
                #[cfg(test)]
                _panic: panic,
            })
        };
        if let Some(old) = replaced {
            let _ = blocking(move || drop(old)).await;
        }
        Ok(DevicesMonitorResult { test_id: id })
    }

    /// `devices.unmonitor`: ends the device test of `owner` (any test with `None`) and closes its devices.
    pub async fn stop_device_test(&self, owner: Option<ConnectionId>) -> Result<Empty, RpcError> {
        let test = {
            let mut testing = self.testing();
            if testing
                .as_ref()
                .is_some_and(|t| owner.is_none_or(|o| t.owner == o))
            {
                testing.take()
            } else {
                None
            }
        };
        if let Some(test) = test {
            // A failure while closing (a device guard that panics) is the test's end all the same.
            let _ = blocking(move || drop(test)).await;
        }
        Ok(Empty {})
    }

    /// Whether a device test runs, and for whom.
    pub fn device_test_owner(&self) -> Option<ConnectionId> {
        self.testing().as_ref().map(|t| t.owner)
    }

    /// A guard that ends `owner`'s device test when dropped: a connection holds one, so a test never outlives it.
    pub fn device_test_guard(&self, owner: ConnectionId) -> DeviceTestGuard {
        DeviceTestGuard {
            inner: Arc::downgrade(&self.inner),
            owner,
        }
    }

    fn kept(&self, id: Option<&str>) -> Result<DictationResult, RpcError> {
        let none = || protocol_error(ErrorCode::NoResult, "there is no kept result");
        let last = self.inner.last.get().ok_or_else(none)?;
        match id {
            Some(id) if id != last.id => Err(protocol_error(
                ErrorCode::NoResult,
                format!("no kept result has id {id}"),
            )),
            _ => Ok(last),
        }
    }

    /// `result.last`: the kept result with its text, only to the client that asks.
    pub fn last(&self) -> Option<DictationResult> {
        self.inner.last.get()
    }

    /// `result.copy`: the kept result's final or raw text on the clipboard.
    pub async fn copy(&self, params: ResultCopyParams) -> Result<Empty, RpcError> {
        let kept = self.kept(params.id.as_deref())?;
        let text = match params.variant {
            CopyVariant::Final => kept.text,
            CopyVariant::Raw => kept.raw,
        };
        // Sanitised and one line like every other delivery: a replacement rule or a transcript may hold escape
        // sequences and line breaks, which a later paste would hand to a terminal.
        let text = crate::sink::text::for_clipboard(&text);
        let clipboard = Arc::clone(&self.inner.deps.clipboard);
        blocking(move || quiet::guarded("the clipboard", || clipboard.set_text(&text)))
            .await?
            .ok_or_else(|| internal("the clipboard failed"))?
            .map_err(|e| protocol_error(ErrorCode::ClipboardUnavailable, e.to_string()))?;
        Ok(Empty {})
    }

    /// `result.deliver`: the kept result again, to a sink and target ("insert again"). With the same sink and
    /// no target, it goes to the dictation's own target.
    pub async fn deliver(&self, params: ResultDeliverParams) -> Result<Delivery, RpcError> {
        let kept = self.kept(params.id.as_deref())?;
        let target = match params.target {
            None if params.sink == kept.sink => kept.target,
            target => target,
        };
        let sinks = Arc::clone(&self.inner.deps.sinks);
        let kind = params.sink;
        let name = format!("sink {}", sink_name(kind));
        blocking(move || {
            quiet::guarded(&name, || {
                let sink = sinks.get(kind)?;
                sink.check(target.as_ref())?;
                Ok(sink.deliver(
                    &kept.text,
                    &DeliverOptions {
                        target: target.as_ref(),
                    },
                ))
            })
        })
        .await?
        .ok_or_else(|| internal(format!("sink {} failed while delivering", sink_name(kind))))?
        .map_err(|e| check_error(e, kind))
    }

    /// `result.clear`: deletes the kept result.
    pub fn clear(&self) -> Result<Empty, RpcError> {
        self.inner.last.clear().map_err(internal)?;
        Ok(Empty {})
    }
}

#[cfg(test)]
impl Engine {
    /// Test hooks for the next session.
    fn set_hooks(&self, hooks: run::TestHooks) {
        *self.inner.hooks.lock().unwrap() = hooks;
    }
}

#[cfg(test)]
mod tests;
