//! The Whisper backend: Whisper models run by transcribe.cpp through transcribe-cpp (ADR 0022), on one dedicated
//! worker thread that owns the loaded model and its session and keeps them warm across sessions (design 3).

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use transcribe_cpp::{
    Backend, Model, ModelOptions, RunExtension, RunOptions, Session, SessionOptions, TimestampKind,
    WhisperRunOptions,
};

use super::silence::{self, Segment};
use super::vad;
use super::{
    CheckedFile, FileId, Language, Request, TranscribeError, Transcriber, Transcript, Vad, prompt,
};

/// The language codes of Whisper's models, in the engine's order (transcribe.cpp's Whisper table, the same as
/// whisper.cpp's). transcribe-cpp has no lookup without a loaded model, so Earful keeps its own list, and only codes
/// are known: a full name such as `english` is not (switch-to-transcribe-cpp design 8).
const WHISPER_LANGUAGES: &[&str] = &[
    "en", "zh", "de", "es", "ru", "ko", "fr", "ja", "pt", "tr", "pl", "ca", "nl", "ar", "sv", "it",
    "id", "hi", "fi", "vi", "he", "uk", "el", "ms", "cs", "ro", "da", "hu", "ta", "no", "th", "ur",
    "hr", "bg", "lt", "la", "mi", "ml", "cy", "sk", "te", "fa", "lv", "bn", "sr", "az", "sl", "kn",
    "et", "mk", "br", "eu", "is", "hy", "ne", "mn", "bs", "kk", "sq", "sw", "gl", "mr", "pa", "si",
    "km", "sn", "yo", "so", "af", "oc", "ka", "be", "tg", "sd", "gu", "am", "yi", "lo", "uz", "fo",
    "ht", "ps", "tk", "nn", "mt", "sa", "lb", "my", "bo", "tl", "mg", "as", "tt", "haw", "ln",
    "ha", "ba", "jw", "su", "yue",
];

/// Whether Whisper knows `code` as a language (for config validation).
pub fn known_language(code: &str) -> bool {
    WHISPER_LANGUAGES.contains(&code)
}

/// Turns transcribe.cpp's and ggml's log off, once per process, before the first model or device call. Earful has
/// no log of its own (it writes a few `earful: ...` lines to stderr), and the library's lines can hold fragments of
/// the transcript, which nothing may log (speech-transcription spec). `clippy.toml` bans turning it on.
pub fn quiet_logging() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(transcribe_cpp::disable_logging);
}

/// How a Whisper model is loaded: on `device` (the Vulkan GPU [`crate::variant::gpu`] chose) or the CPU, and read
/// into memory, never mapped, so nothing written to the file after its check reaches the engine (design 4).
fn model_options(device: Option<transcribe_cpp::Device>) -> ModelOptions {
    ModelOptions {
        backend: if device.is_some() {
            Backend::Vulkan
        } else {
            Backend::Cpu
        },
        device,
        no_mmap: true,
        ..ModelOptions::default()
    }
}

enum Job {
    Load(CheckedFile),
    Run(Arc<Request>, Sender<Result<Transcript, TranscribeError>>),
    /// Test hook: panic inside the worker, as a bug in a job would.
    #[cfg(test)]
    Panic,
}

/// What the transcriber and its worker share.
#[derive(Default)]
struct Shared {
    /// Set when the transcriber is dropped: the running inference aborts.
    shutdown: AtomicBool,
    /// Models loaded successfully so far.
    loads: AtomicU64,
    /// VAD models loaded successfully so far.
    vad_loads: AtomicU64,
    /// Whisper inferences started so far.
    inferences: AtomicU64,
    /// Whisper inferences a cancel stopped.
    aborts: AtomicU64,
    /// The engine's cancel token of the running inference, which dropping the transcriber cancels.
    running: Mutex<Option<transcribe_cpp::CancelToken>>,
    /// Decoding settings built so far ([`ParamsCache`]).
    param_builds: AtomicU64,
    /// The VAD model, when not the one next to each request's Whisper model ([`Vad::Own`]).
    #[cfg(any(test, feature = "test-mode"))]
    vad_model: Option<PathBuf>,
    /// Skip the energy gate and the voice activity model: every request goes straight to Whisper.
    #[cfg(any(test, feature = "test-mode"))]
    straight_to_model: bool,
    /// Whisper's thread count, when pinned ([`TestOptions::threads`]).
    #[cfg(any(test, feature = "test-mode"))]
    threads: Option<i32>,
    /// The segments of the last request and Earful's decision on each ([`WhisperTranscriber::last_segments`]).
    #[cfg(any(test, feature = "test-mode"))]
    trace: Mutex<Vec<silence::Decision>>,
}

/// How a test or test-mode transcriber differs from Earful's ([`WhisperTranscriber::for_tests`]).
#[cfg(any(test, feature = "test-mode"))]
#[derive(Debug, Clone, Default)]
pub struct TestOptions {
    /// The VAD model for [`Vad::Own`] requests, instead of the one next to each request's Whisper model.
    pub vad_model: Option<PathBuf>,
    /// Skip the energy gate and the voice activity model: every request goes straight to Whisper, so the model
    /// tests see what Whisper and Earful's no-speech rule make of noise alone (switch-to-transcribe-cpp design 7).
    pub straight_to_model: bool,
    /// Whisper's thread count instead of the machine's: its sums, and so its words, change with it.
    pub threads: Option<i32>,
}

/// Whisper on its own worker thread. Jobs run one at a time, in order; the last model stays loaded until the
/// transcriber is dropped. A worker that dies (a panic) is replaced on the next request, which loads the model
/// again.
pub struct WhisperTranscriber {
    jobs: Mutex<Option<Sender<Job>>>,
    workers: Mutex<Vec<JoinHandle<()>>>,
    shared: Arc<Shared>,
}

impl WhisperTranscriber {
    /// Starts the worker thread. Loads nothing yet.
    ///
    /// Each request first runs the energy gate, then Silero VAD (design 18): no speech ends there, without
    /// Whisper, and Whisper hears only the span the VAD found. The VAD model is the catalogue's
    /// [`VAD_FILE`](crate::models::catalogue::VAD_FILE) in the folder of the request's Whisper model, the models
    /// folder, where `Models` installs it with every Whisper model (`Models::vad_path`). A request whose VAD
    /// model is missing or damaged fails with [`TranscribeError::Load`] naming it, since a usable model is Whisper
    /// and VAD (design 6).
    pub fn new() -> Result<Self, TranscribeError> {
        Self::start(Shared::default())
    }

    /// Like [`new`](Self::new), but with the VAD model at `vad_model` for [`Vad::Own`] requests instead of the one
    /// next to each request's Whisper model. Test and test-mode builds only.
    #[cfg(any(test, feature = "test-mode"))]
    pub fn with_vad_model(vad_model: PathBuf) -> Result<Self, TranscribeError> {
        Self::start(Shared {
            vad_model: Some(vad_model),
            ..Shared::default()
        })
    }

    /// A transcriber with `options`. Test and test-mode builds only.
    #[cfg(any(test, feature = "test-mode"))]
    pub fn for_tests(options: TestOptions) -> Result<Self, TranscribeError> {
        Self::start(Shared {
            vad_model: options.vad_model,
            straight_to_model: options.straight_to_model,
            threads: options.threads,
            ..Shared::default()
        })
    }

    /// The segments Whisper returned for the last request and whether Earful kept each; empty when the energy
    /// gate or the voice activity model decided. Test and test-mode builds only.
    #[cfg(any(test, feature = "test-mode"))]
    pub fn last_segments(&self) -> Vec<silence::Decision> {
        self.shared
            .trace
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn start(shared: Shared) -> Result<Self, TranscribeError> {
        quiet_logging();
        let shared = Arc::new(shared);
        let (tx, worker) = spawn(&shared)?;
        Ok(Self {
            jobs: Mutex::new(Some(tx)),
            workers: Mutex::new(vec![worker]),
            shared,
        })
    }

    /// Where [`Vad::Own`] requests with Whisper model `model` look for the VAD model.
    #[cfg(any(test, feature = "test-mode"))]
    pub fn vad_model_path(&self, model: &Path) -> PathBuf {
        self.shared
            .vad_model
            .clone()
            .unwrap_or_else(|| vad::model_path(model))
    }

    /// The state of the VAD model for Whisper model `model`: unless it is [`vad::VadFile::Ready`], requests fail
    /// until a model install puts it back. (The service reports the installed state through `Models`, which also
    /// checks its SHA-256: `models.list` and `State.needs`.)
    #[cfg(any(test, feature = "test-mode"))]
    pub fn vad_status(&self, model: &Path) -> vad::VadFile {
        vad::check_file(&self.vad_model_path(model))
    }

    /// How many Whisper inferences have started (requests that got past the gate and the VAD).
    pub fn inferences(&self) -> u64 {
        self.shared.inferences.load(Ordering::Relaxed)
    }

    /// How many Whisper inferences a cancel stopped (rather than letting them run to the end).
    pub fn aborts(&self) -> u64 {
        self.shared.aborts.load(Ordering::Relaxed)
    }

    /// How many times the decoding settings were built: once per language and vocabulary in a row.
    pub fn param_builds(&self) -> u64 {
        self.shared.param_builds.load(Ordering::Relaxed)
    }

    /// How many times a VAD model was loaded: stays the same while it is warm.
    pub fn vad_loads(&self) -> u64 {
        self.shared.vad_loads.load(Ordering::Relaxed)
    }

    /// How many times a model was loaded: stays the same while the model is warm.
    pub fn loads(&self) -> u64 {
        self.shared.loads.load(Ordering::Relaxed)
    }

    /// Sends a job, starting a new worker if the last one died.
    fn send(&self, job: Job) -> bool {
        let Ok(mut jobs) = self.jobs.lock() else {
            return false;
        };
        let job = match jobs.as_ref().map(|tx| tx.send(job)) {
            Some(Ok(())) => return true,
            Some(Err(mpsc::SendError(job))) => job,
            None => return false, // dropping
        };
        let Ok((tx, worker)) = spawn(&self.shared) else {
            return false;
        };
        if let Ok(mut workers) = self.workers.lock() {
            workers.push(worker);
        }
        let sent = tx.send(job).is_ok();
        *jobs = Some(tx);
        sent
    }
}

fn spawn(shared: &Arc<Shared>) -> Result<(Sender<Job>, JoinHandle<()>), TranscribeError> {
    let (tx, rx) = mpsc::channel();
    let shared = Arc::clone(shared);
    // Built on the thread that owns it for its whole life, with its cached decoding settings.
    let handle = std::thread::Builder::new()
        .name("earful-whisper".into())
        .spawn(move || {
            let worker = Worker {
                loaded: None,
                vad: None,
                failed: None,
                params: ParamsCache::default(),
                threads: pinned_threads(&shared).unwrap_or_else(threads),
                shared,
            };
            worker.run(&rx);
        })
        .map_err(|e| TranscribeError::Inference(format!("cannot start the Whisper thread: {e}")))?;
    Ok((tx, handle))
}

impl Drop for WhisperTranscriber {
    fn drop(&mut self) {
        // Abort what is running, close the queue, and wait for the worker to drop the model.
        self.shared.shutdown.store(true, Ordering::Release);
        if let Some(token) = self
            .shared
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            token.cancel();
        }
        if let Ok(mut g) = self.jobs.lock() {
            g.take();
        }
        if let Ok(mut workers) = self.workers.lock() {
            for h in workers.drain(..) {
                let _ = h.join();
            }
        }
    }
}

impl Transcriber for WhisperTranscriber {
    fn preload(&self, model: &CheckedFile) {
        self.send(Job::Load(model.clone()));
    }

    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError> {
        let request = Arc::new(request);
        // A worker that dies with this job still queued drops the reply; the second try goes to its replacement.
        for _ in 0..2 {
            let (tx, rx) = mpsc::channel();
            if !self.send(Job::Run(Arc::clone(&request), tx)) {
                break;
            }
            if let Ok(result) = rx.recv() {
                return result;
            }
        }
        Err(TranscribeError::Inference(
            "the Whisper thread stopped".into(),
        ))
    }
}

struct Loaded {
    path: PathBuf,
    /// The loaded file's identity ([`file_id`](super::file_id)): a file replaced or rewritten at the same path (a reinstall
    /// renames a new one over it) is loaded again.
    file: Option<FileId>,
    multilingual: bool,
    session: Session,
}

struct Worker {
    loaded: Option<Loaded>,
    /// The voice activity detector and the identity of the file it was parsed from.
    vad: Option<(vad::Detector, Option<FileId>)>,
    /// The last load failure and the file it was for, kept so a failed preload is reported once by the next run
    /// instead of retried; a different file at that path is tried.
    failed: Option<(PathBuf, Option<FileId>, String)>,
    /// The decoding settings of the last language and vocabulary.
    params: ParamsCache,
    /// Whisper's thread count.
    threads: i32,
    shared: Arc<Shared>,
}

/// The decoding settings for the last language and initial prompt, kept for the worker's lifetime and counted, so
/// tests see that a request with the same language and vocabulary reuses them.
#[derive(Default)]
struct ParamsCache {
    last: Option<(&'static str, Option<String>, RunOptions)>,
    /// Settings built so far.
    builds: u64,
}

/// The thread count a test pinned, if any.
fn pinned_threads(shared: &Shared) -> Option<i32> {
    #[cfg(any(test, feature = "test-mode"))]
    return shared.threads;
    #[cfg(not(any(test, feature = "test-mode")))]
    {
        let _ = shared;
        None
    }
}

/// The temperature fallback's sampler seed (any value but 0, which is random).
const SAMPLER_SEED: u32 = 1;

impl ParamsCache {
    /// The settings for `language` (Whisper's own code, or `auto`) and `prompt` (design 9): greedy decoding with
    /// the engine's temperature fallback, no tokens carried from one window to the next (`no_context` before),
    /// the vocabulary as the initial prompt, segment timestamps for the per-segment rule, and the engine's own
    /// no-speech rule per 30 s window. Blank and non-speech-token suppression are always on in transcribe.cpp.
    fn get(&mut self, language: &'static str, prompt: Option<&str>) -> RunOptions {
        if let Some((l, p, params)) = &self.last
            && *l == language
            && p.as_deref() == prompt
        {
            return params.clone();
        }
        self.builds += 1;
        let params = RunOptions {
            language: (language != "auto").then(|| language.to_owned()),
            timestamps: TimestampKind::Segment,
            family: Some(RunExtension::Whisper(WhisperRunOptions {
                initial_prompt: prompt.map(str::to_owned),
                condition_on_prev_tokens: Some(false),
                no_speech_thold: Some(silence::NO_SPEECH_THRESHOLD),
                logprob_thold: Some(silence::LOGPROB_THRESHOLD),
                // A fixed seed for the fallback's sampler, as whisper.cpp had: 0 draws a new one each run, so
                // the same audio could give other text.
                seed: Some(SAMPLER_SEED),
                ..WhisperRunOptions::default()
            })),
            ..RunOptions::default()
        };
        self.last = Some((language, prompt.map(str::to_owned), params.clone()));
        params
    }
}

/// `code` as Whisper's own `'static` language code (`None`: auto-detect, as `"auto"`), or `None` when Whisper does
/// not know it.
fn static_language(code: Option<&str>) -> Option<&'static str> {
    match code {
        None => Some("auto"),
        Some(code) => WHISPER_LANGUAGES.iter().copied().find(|l| *l == code),
    }
}

impl Worker {
    fn run(mut self, jobs: &Receiver<Job>) {
        while let Ok(job) = jobs.recv() {
            match job {
                Job::Load(path) => {
                    let _ = catch_unwind(AssertUnwindSafe(|| self.ensure(&path).map(|_| ())));
                }
                Job::Run(request, reply) => {
                    let result = catch_unwind(AssertUnwindSafe(|| self.transcribe(&request)))
                        .unwrap_or_else(|_| {
                            // The model's state may be half-written: drop it, so the next request loads afresh.
                            self.loaded = None;
                            self.vad = None;
                            Err(TranscribeError::Inference(
                                "the Whisper worker failed".into(),
                            ))
                        });
                    let _ = reply.send(result);
                }
                #[cfg(test)]
                Job::Panic => panic!("test panic in the Whisper worker"),
            }
        }
    }

    /// The loaded model for `model`, loaded first when another file, or none, is loaded. Only a file that is still
    /// the one checked is loaded, and one that changed during the load is dropped again.
    fn ensure(&mut self, model: &CheckedFile) -> Result<&mut Loaded, TranscribeError> {
        let path = model.path.as_path();
        // The engine reads the open file that was checked, not whatever is at the path by the time it opens it.
        let opened = model.open()?;
        let file = Some(opened.id());
        if self
            .loaded
            .as_ref()
            .is_none_or(|l| l.path != path || l.file != file)
        {
            if let Some((failed, failed_file, message)) = &self.failed
                && failed == path
                && *failed_file == file
            {
                let err = TranscribeError::Load {
                    model: path.to_owned(),
                    message: message.clone(),
                };
                // Report it once, then let the next request try again (the file may have been replaced).
                self.failed = None;
                return Err(err);
            }
            // Drop the old model first, so two never share memory.
            self.loaded = None;
            match load(
                path,
                &opened.engine_path(),
                file,
                self.threads,
                model.cpu_only(),
            ) {
                Ok(l) => {
                    self.shared.loads.fetch_add(1, Ordering::Relaxed);
                    // Rewritten while it was read: what was parsed may not be what was checked.
                    if !opened.unchanged() {
                        return Err(TranscribeError::Load {
                            model: path.to_owned(),
                            message: "the file changed while it was loaded; try again".into(),
                        });
                    }
                    self.loaded = Some(l);
                }
                Err(message) => {
                    self.failed = Some((path.to_owned(), file, message.clone()));
                    return Err(TranscribeError::Load {
                        model: path.to_owned(),
                        message,
                    });
                }
            }
        }
        self.failed = None;
        self.loaded
            .as_mut()
            .ok_or_else(|| TranscribeError::Inference("no model loaded".into()))
    }

    /// The VAD model for `request`, loaded if needed: the request's file, else the transcriber's, else the one next
    /// to its Whisper model. `None` for [`Vad::Off`]: the energy gate alone decides.
    fn ensure_vad(
        &mut self,
        request: &Request,
    ) -> Result<Option<&mut vad::Detector>, TranscribeError> {
        let file = match &request.vad {
            Vad::Off => return Ok(None),
            Vad::File(file) => file.clone(),
            #[cfg(any(test, feature = "test-mode"))]
            Vad::Own => CheckedFile::unchecked(
                self.shared
                    .vad_model
                    .clone()
                    .unwrap_or_else(|| vad::model_path(&request.model.path)),
            ),
        };
        let path = file.path.clone();
        if vad::check_file(&path) == vad::VadFile::Missing {
            return Err(TranscribeError::Load {
                model: path,
                message: "the voice activity model is not installed; install a model to add it"
                    .into(),
            });
        }
        let opened = file.open()?;
        let id = Some(opened.id());
        // A detector is kept once parsed (its bytes are in memory); a request for another checked file loads that.
        if self
            .vad
            .as_ref()
            .is_none_or(|(d, loaded)| d.path() != path || (file.checked.is_some() && *loaded != id))
        {
            self.vad = None;
            let detector =
                vad::Detector::load_as(&opened.engine_path(), &path).map_err(|message| {
                    TranscribeError::Load {
                        model: path.clone(),
                        message,
                    }
                })?;
            self.shared.vad_loads.fetch_add(1, Ordering::Relaxed);
            if !opened.unchanged() {
                return Err(TranscribeError::Load {
                    model: path,
                    message: "the file changed while it was loaded; try again".into(),
                });
            }
            self.vad = Some((detector, id));
        }
        Ok(self.vad.as_mut().map(|(d, _)| d))
    }

    fn transcribe(&mut self, request: &Request) -> Result<Transcript, TranscribeError> {
        let shared = Arc::clone(&self.shared);
        let cancelled = {
            let shared = Arc::clone(&shared);
            let token = request.cancel.clone();
            move || request_cancelled(&shared, &token)
        };
        if cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        #[cfg(any(test, feature = "test-mode"))]
        shared
            .trace
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        #[cfg(any(test, feature = "test-mode"))]
        let straight = shared.straight_to_model;
        #[cfg(not(any(test, feature = "test-mode")))]
        let straight = false;
        if !straight && !silence::has_sound(&request.audio) {
            return Ok(Transcript::NoSpeech);
        }
        let vad = if straight {
            None
        } else {
            self.ensure_vad(request)?
        };
        // The per-segment rule measures each segment against the sound threshold of the whole recording.
        let threshold = silence::sound_threshold(&request.audio);
        let audio: &[f32] = match vad {
            Some(detector) => match detector.speech_span(&request.audio, &cancelled) {
                Ok(None) => return Ok(Transcript::NoSpeech),
                Ok(Some(span)) => &request.audio[span],
                Err(vad::VadError::Cancelled) => return Err(TranscribeError::Cancelled),
                Err(vad::VadError::Failed(message)) => {
                    return Err(TranscribeError::Inference(format!(
                        "voice detection failed: {message}"
                    )));
                }
            },
            None => &request.audio,
        };
        let multilingual = self.ensure(&request.model)?.multilingual;
        // An English-only model always transcribes English (speech-transcription spec, "Language").
        let language = match (&request.language, multilingual) {
            (_, false) => Some("en"),
            (Language::Auto, true) => None,
            (Language::Code(code), true) => Some(code.as_str()),
        };
        let Some(language) = static_language(language) else {
            return Err(TranscribeError::Inference(format!(
                "unknown language {:?}",
                language.unwrap_or_default()
            )));
        };
        let prompt = prompt::initial_prompt(&request.vocabulary);
        let builds = self.params.builds;
        let params = self.params.get(language, prompt.as_deref());
        if self.params.builds != builds {
            shared.param_builds.fetch_add(1, Ordering::Relaxed);
        }
        let loaded = self
            .loaded
            .as_mut()
            .ok_or_else(|| TranscribeError::Inference("no model loaded".into()))?;
        // Cancel through the engine's own token, which transcribe.cpp polls between encoder and decoder steps: the
        // request's token is that token, and dropping the transcriber cancels it too (`running`).
        let token = request.cancel.engine();
        *shared.running.lock().unwrap_or_else(|e| e.into_inner()) = Some(token.clone());
        if cancelled() {
            shared
                .running
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            return Err(TranscribeError::Cancelled);
        }
        loaded.session.set_cancel_token(token);
        shared.inferences.fetch_add(1, Ordering::Relaxed);
        let result = loaded.session.run(audio, &params);
        let aborted = loaded.session.was_aborted();
        loaded.session.clear_cancel_token();
        shared
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if cancelled() {
            // A cancelled run returns a partial transcript, which is dropped.
            if aborted {
                shared.aborts.fetch_add(1, Ordering::Relaxed);
            }
            return Err(TranscribeError::Cancelled);
        }
        let Some(result) = run_outcome(result)? else {
            return Ok(Transcript::NoSpeech);
        };
        let segments = segments_of(&result);
        #[cfg(any(test, feature = "test-mode"))]
        {
            *shared.trace.lock().unwrap_or_else(|e| e.into_inner()) = segments
                .iter()
                .map(|s| silence::Decision {
                    segment: s.clone(),
                    kept: silence::keeps(s, audio, threshold),
                })
                .collect();
        }
        Ok(silence::decide(&segments, audio, threshold))
    }
}

/// What a run's result means: the transcript to decide on, `None` for no speech, or an inference error. A decode
/// stopped at the generation budget, or once its output began repeating, keeps what it decoded before (one copy of
/// a repeat), as whisper.cpp returned it; audio too short for the engine is no speech.
fn run_outcome(
    result: Result<transcribe_cpp::Transcript, transcribe_cpp::Error>,
) -> Result<Option<transcribe_cpp::Transcript>, TranscribeError> {
    match result {
        Ok(result) => Ok(Some(result)),
        Err(
            transcribe_cpp::Error::OutputTruncated {
                partial: Some(partial),
                ..
            }
            | transcribe_cpp::Error::OutputRepetition {
                partial: Some(partial),
                ..
            },
        ) => Ok(Some(*partial)),
        Err(transcribe_cpp::Error::InputTooShort(_)) => Ok(None),
        Err(e) => Err(TranscribeError::Inference(e.to_string())),
    }
}

/// The segments of `result`, with their span in samples. transcribe.cpp 0.6.0 returns no token rows for Whisper,
/// so there is no per-segment confidence to carry (switch-to-transcribe-cpp design 7).
fn segments_of(result: &transcribe_cpp::Transcript) -> Vec<Segment> {
    let samples = |ms: i64| {
        usize::try_from(ms.max(0))
            .unwrap_or(usize::MAX)
            .saturating_mul(16)
    };
    result
        .segments
        .iter()
        .map(|s| Segment {
            text: s.text.clone(),
            start: samples(s.t0_ms),
            end: samples(s.t1_ms),
        })
        .collect()
}

fn request_cancelled(shared: &Shared, token: &super::CancelToken) -> bool {
    token.is_cancelled() || shared.shutdown.load(Ordering::Acquire)
}

/// Loads the model at `path` from `source` (the open file [`CheckedFile::open`] checked); `file` is its identity,
/// taken before reading it, so a file replaced during the load is loaded again by the next request. It loads onto
/// the Vulkan GPU when the build has one ([`crate::variant::gpu`]), and onto the CPU when there is none or loading
/// there fails (design 6).
fn load(
    path: &Path,
    source: &Path,
    file: Option<FileId>,
    threads: i32,
    cpu_only: bool,
) -> Result<Loaded, String> {
    if !source.is_file() {
        return Err("the file does not exist".into());
    }
    quiet_logging();
    if cpu_only && crate::variant::gpu().is_some() {
        eprintln!(
            "earful: {} runs on the CPU only, not the GPU, since the GPU gives wrong text for large models",
            path.file_name().unwrap_or_default().to_string_lossy()
        );
    }
    let model = match device_for(cpu_only, crate::variant::gpu) {
        Some(device) => Model::load_with(source, &model_options(Some(device)))
            .or_else(|_| Model::load_with(source, &model_options(None))),
        None => Model::load_with(source, &model_options(None)),
    }
    .map_err(|e| e.to_string())?;
    let multilingual = model
        .capabilities()
        .map_err(|e| e.to_string())?
        .languages
        .len()
        > 1;
    let session = model
        .session_with(&SessionOptions {
            n_threads: threads,
            ..SessionOptions::default()
        })
        .map_err(|e| e.to_string())?;
    Ok(Loaded {
        path: path.to_owned(),
        file,
        multilingual,
        session,
    })
}

/// The GPU a model loads onto: `gpu`'s choice ([`crate::variant::gpu`]), or none (the CPU) for a CPU-only model,
/// whatever the `backend` setting allows. The engine's Vulkan path gives wrong text for large models
/// (add-large-v3-turbo design 4), so `gpu` is not asked here. [`load`] still asks [`crate::variant::gpu`] whether
/// there is a GPU, which lists the devices once per process, to log that a CPU-only model does not use it.
fn device_for<D>(cpu_only: bool, gpu: impl FnOnce() -> Option<D>) -> Option<D> {
    if cpu_only { None } else { gpu() }
}

/// Threads for inference: half the CPUs this process may use ([`threads_for`]). `available_parallelism` counts
/// those the affinity mask and the cgroup quota allow.
fn threads() -> i32 {
    threads_from(std::thread::available_parallelism().ok().map(|n| n.get()))
}

/// [`threads_for`] the CPU count, or for 4 CPUs when it cannot be read: the same rule, so 2 threads.
fn threads_from(cpus: Option<usize>) -> i32 {
    threads_for(cpus.unwrap_or(4))
}

/// Half of `cpus`, at least 1 and at most 8 (more rarely helps ggml). ggml's threads wait for each other at every
/// step, so with one on every CPU a single busy thread elsewhere stalls them all, and a transcription takes 3 to
/// 20 times as long (#102). Half leaves that room, and with SMT it is about the physical cores, which do the work.
fn threads_for(cpus: usize) -> i32 {
    (cpus / 2).clamp(1, 8) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A CPU-only model loads on the CPU without asking for the GPU, whatever `backend` allows; any other model
    /// loads on the GPU the rule chose (add-large-v3-turbo design 4).
    #[test]
    fn a_cpu_only_model_never_loads_on_the_gpu() {
        let mut asked = false;
        assert_eq!(
            device_for(true, || {
                asked = true;
                Some(1)
            }),
            None
        );
        assert!(!asked, "device_for did not ask for the GPU");
        assert_eq!(device_for(false, || Some(1)), Some(1));
        assert_eq!(device_for::<i32>(false, || None), None);
    }

    #[test]
    fn inference_leaves_half_the_cpus_free_with_at_least_one_and_at_most_eight() {
        // ggml's threads wait for each other at every step, so one busy CPU stalls them all when they take every
        // CPU (#102); half leaves room for the rest of the machine and is about the physical cores with SMT.
        let rule: Vec<i32> = [1, 2, 3, 4, 6, 8, 12, 16, 32, 64]
            .into_iter()
            .map(threads_for)
            .collect();
        assert_eq!(rule, [1, 1, 1, 2, 3, 4, 6, 8, 8, 8]);
    }

    #[test]
    fn an_unknown_cpu_count_counts_as_four_cpus_so_two_threads() {
        // The same rule as a known count: a machine that cannot say how many CPUs it has keeps half of 4 free.
        assert_eq!(threads_from(None), threads_for(4));
        assert_eq!(threads_from(None), 2);
        assert_eq!(threads_from(Some(16)), 8);
    }

    fn speechlike() -> Vec<f32> {
        // Bursts of tone with pauses, enough to pass the energy gate.
        (0..16_000)
            .map(|i| {
                if (i / 2400) % 2 == 1 {
                    0.2 * (i as f32 * 0.09).sin()
                } else {
                    0.0
                }
            })
            .collect()
    }

    fn request(model: &Path, audio: Vec<f32>) -> Request {
        Request {
            model: CheckedFile::unchecked(model),
            audio,
            language: Language::Auto,
            vocabulary: vec![],
            vad: Vad::Own,
            cancel: super::super::CancelToken::new(),
        }
    }

    #[test]
    fn decoding_settings_are_built_once_per_language_and_prompt() {
        // Built once per language and vocabulary in a row, and kept.
        let mut cache = ParamsCache::default();
        drop(cache.get("en", None));
        drop(cache.get("en", None));
        assert_eq!(cache.builds, 1);
        drop(cache.get("en", Some("LibriVox.")));
        drop(cache.get("en", Some("LibriVox.")));
        assert_eq!(cache.builds, 2);
        drop(cache.get("auto", Some("LibriVox.")));
        assert_eq!(cache.builds, 3);
        drop(cache.get("auto", None));
        assert_eq!(cache.builds, 4);
    }

    #[test]
    fn the_same_audio_decodes_the_same_way() {
        // The temperature fallback samples; seed 0 would draw a new seed on every run.
        let Some(RunExtension::Whisper(w)) = ParamsCache::default().get("en", None).family else {
            panic!("no Whisper settings");
        };
        assert!(w.seed.is_some_and(|s| s != 0), "{:?}", w.seed);
    }

    #[test]
    fn audio_too_short_for_the_engine_is_no_speech() {
        // A very short voice span, or a straight-to-model case, is not an error (`error_inference`).
        let too_short = transcribe_cpp::Error::InputTooShort("audio is 0.1 s".into());
        assert!(matches!(run_outcome(Err(too_short)), Ok(None)));
        let other = transcribe_cpp::Error::Busy("busy".into());
        assert!(matches!(
            run_outcome(Err(other)),
            Err(TranscribeError::Inference(_))
        ));
    }

    #[test]
    fn languages_resolve_to_whispers_own_codes() {
        assert_eq!(static_language(Some("de")), Some("de"));
        assert_eq!(static_language(None), Some("auto"));
        assert_eq!(static_language(Some("xx")), None);
    }

    #[test]
    fn languages() {
        assert!(known_language("en"));
        assert!(known_language("de"));
        assert!(known_language("yue"));
        assert!(!known_language("xx"));
        assert!(!known_language("e\0n"));
    }

    #[test]
    fn only_language_codes_are_known() {
        // switch-to-transcribe-cpp design 8: codes only, as the config accepts them; a full name is refused.
        for name in ["english", "English", "german", "auto", ""] {
            assert!(!known_language(name), "{name}");
            assert_eq!(static_language(Some(name)), None, "{name}");
        }
        for code in crate::config::LANGUAGES.iter().filter(|c| **c != "auto") {
            assert!(known_language(code), "{code}");
        }
    }

    #[test]
    fn every_model_is_read_into_memory() {
        // switch-to-transcribe-cpp design 4: no model file is mapped, so nothing written to it after its check
        // reaches the engine.
        assert!(model_options(None).no_mmap);
        assert_eq!(model_options(None).backend, transcribe_cpp::Backend::Cpu);
        assert!(vad::model_options().no_mmap);
        assert_eq!(vad::model_options().backend, transcribe_cpp::Backend::Cpu);
    }

    #[test]
    fn straight_to_model_skips_the_energy_gate_and_the_voice_activity_model() {
        // Silence would stop at the gate, and a missing VAD model would be a load error naming it: straight to the
        // model, the request reaches the Whisper model's load instead, and no VAD is loaded.
        let dir = tempfile::tempdir().unwrap();
        let model = dir.path().join("ggml-tiny.bin");
        let normal = WhisperTranscriber::new().unwrap();
        assert_eq!(
            normal.transcribe(request(&model, vec![0.0; 16_000])),
            Ok(Transcript::NoSpeech)
        );
        assert!(normal.last_segments().is_empty(), "the gate decided");
        let w = WhisperTranscriber::for_tests(TestOptions {
            straight_to_model: true,
            threads: Some(4),
            ..TestOptions::default()
        })
        .unwrap();
        match w.transcribe(request(&model, vec![0.0; 16_000])) {
            Err(TranscribeError::Load { model: m, .. }) => assert_eq!(m, model),
            other => panic!("{other:?}"),
        }
        assert_eq!(w.vad_loads(), 0);
    }

    #[test]
    fn pinned_threads_reach_the_worker() {
        let pinned = Shared {
            threads: Some(3),
            ..Shared::default()
        };
        assert_eq!(pinned_threads(&pinned), Some(3));
        assert_eq!(pinned_threads(&Shared::default()), None);
    }

    #[test]
    fn a_failed_load_is_kept_only_for_the_same_file() {
        // A load fails (no file yet); then a file appears at the path. The next request tries that file instead
        // of reporting the old failure: here it is not a model either, so that is the error that comes back.
        let dir = tempfile::tempdir().unwrap();
        let model = dir.path().join("ggml-tiny.bin");
        let w = WhisperTranscriber::new().unwrap();
        let mut r = request(&model, speechlike());
        r.vad = Vad::Off;
        match w.transcribe(r.clone()) {
            Err(TranscribeError::Load { message, .. }) => {
                assert_eq!(message, "the file does not exist")
            }
            other => panic!("{other:?}"),
        }
        std::fs::write(&model, b"not a model").unwrap();
        match w.transcribe(r) {
            Err(TranscribeError::Load { message, .. }) => {
                assert_ne!(
                    message, "the file does not exist",
                    "the old failure was reported"
                );
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn silence_needs_no_model() {
        let w = WhisperTranscriber::new().unwrap();
        let missing = Path::new("/nonexistent/model.bin");
        assert_eq!(
            w.transcribe(request(missing, vec![])),
            Ok(Transcript::NoSpeech)
        );
        assert_eq!(
            w.transcribe(request(missing, vec![0.0; 32_000])),
            Ok(Transcript::NoSpeech)
        );
    }

    #[test]
    fn missing_model_fails_and_is_retried() {
        let w = WhisperTranscriber::new().unwrap();
        let missing = Path::new("/nonexistent/model.bin");
        w.preload(&CheckedFile::unchecked(missing));
        for _ in 0..2 {
            let err = w.transcribe(gate_only(missing, speechlike())).unwrap_err();
            assert!(
                matches!(&err, TranscribeError::Load { model, .. } if model == missing),
                "{err:?}"
            );
        }
    }

    #[test]
    fn corrupt_model_fails() {
        let path =
            std::env::temp_dir().join(format!("eng-corrupt-unit-{}.bin", std::process::id()));
        std::fs::write(&path, [0u8; 1024]).unwrap();
        let w = WhisperTranscriber::new().unwrap();
        let result = w.transcribe(gate_only(&path, speechlike()));
        std::fs::remove_file(&path).unwrap();
        assert!(
            matches!(result, Err(TranscribeError::Load { .. })),
            "{result:?}"
        );
    }

    /// A file checked, then rewritten at the same size: what is on disk is no longer what was hashed.
    fn checked_then_rewritten(name: &str) -> (PathBuf, CheckedFile) {
        let path = std::env::temp_dir().join(format!("{name}-{}.bin", std::process::id()));
        std::fs::write(&path, [1u8; 64]).unwrap();
        let checked = CheckedFile::new(&path, super::super::file_id(&path).unwrap());
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&path, [2u8; 64]).unwrap();
        (path, checked)
    }

    #[test]
    fn a_model_changed_since_its_check_is_never_loaded() {
        // harden-dependency-use design 3: neither the preload nor the request parses a file that is not the one
        // whose hash matched.
        let (path, checked) = checked_then_rewritten("changed-model");
        let w = WhisperTranscriber::new().unwrap();
        w.preload(&checked);
        let mut r = gate_only(&path, speechlike());
        r.model = checked;
        let err = w.transcribe(r).unwrap_err();
        std::fs::remove_file(&path).unwrap();
        let TranscribeError::Load { model, message } = &err else {
            panic!("{err:?}")
        };
        assert_eq!(model, &path);
        assert!(
            message.contains("changed since it was checked"),
            "{message}"
        );
        assert_eq!(w.loads(), 0, "the changed file was loaded");
    }

    #[test]
    fn a_voice_activity_model_changed_since_its_check_is_never_loaded() {
        let (path, checked) = checked_then_rewritten("changed-vad");
        let w = WhisperTranscriber::new().unwrap();
        let mut r = request(Path::new("/nonexistent/model.bin"), speechlike());
        r.vad = Vad::File(checked);
        let err = w.transcribe(r).unwrap_err();
        std::fs::remove_file(&path).unwrap();
        assert!(
            matches!(&err, TranscribeError::Load { message, .. } if message.contains("changed since it was checked")),
            "{err:?}"
        );
        assert_eq!(w.vad_loads(), 0, "the changed file was parsed");
    }

    /// A file that starts like a GGUF model, under a `.bin` name.
    fn gguf_file(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("{name}-{}.bin", std::process::id()));
        let mut bytes = b"GGUF".to_vec();
        bytes.extend_from_slice(&[3, 0, 0, 0]);
        bytes.resize(1024, 0);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn a_gguf_model_is_never_loaded() {
        // switch-to-transcribe-cpp design 5: a GGUF file never reaches the engine, whatever its name.
        let path = gguf_file("gguf-model");
        let w = WhisperTranscriber::new().unwrap();
        w.preload(&CheckedFile::unchecked(&path));
        let err = w.transcribe(gate_only(&path, speechlike())).unwrap_err();
        std::fs::remove_file(&path).unwrap();
        assert!(
            matches!(&err, TranscribeError::Load { model, message } if *model == path && message.contains("GGUF")),
            "{err:?}"
        );
        assert_eq!(w.loads(), 0, "the GGUF file was loaded");
    }

    #[test]
    fn a_gguf_voice_activity_model_is_never_loaded() {
        let path = gguf_file("gguf-vad");
        let w = WhisperTranscriber::new().unwrap();
        let mut r = request(Path::new("/nonexistent/model.bin"), speechlike());
        r.vad = Vad::File(CheckedFile::unchecked(path.clone()));
        let err = w.transcribe(r).unwrap_err();
        std::fs::remove_file(&path).unwrap();
        assert!(
            matches!(&err, TranscribeError::Load { model, message } if *model == path && message.contains("GGUF")),
            "{err:?}"
        );
        assert_eq!(w.vad_loads(), 0, "the GGUF file was parsed");
    }

    #[test]
    fn corrupt_vad_model_fails() {
        let path =
            std::env::temp_dir().join(format!("vad-corrupt-unit-{}.bin", std::process::id()));
        std::fs::write(&path, [0u8; 1024]).unwrap();
        let w = WhisperTranscriber::with_vad_model(path.clone()).unwrap();
        let result = w.transcribe(request(Path::new("/nonexistent/model.bin"), speechlike()));
        std::fs::remove_file(&path).unwrap();
        assert!(
            matches!(&result, Err(TranscribeError::Load { model, .. }) if *model == path),
            "{result:?}"
        );
        assert_eq!(w.vad_loads(), 0);
    }

    #[test]
    fn a_damaged_vad_model_is_reported_until_it_is_replaced() {
        let dir = std::env::temp_dir().join(format!("vad-unit-dir-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let model = dir.join("ggml-none.bin");
        let vad_path = vad::model_path(&model);
        let w = WhisperTranscriber::new().unwrap();
        assert_eq!(w.vad_model_path(&model), vad_path);
        assert_eq!(w.vad_status(&model), vad::VadFile::Missing);
        // A truncated download: every request says so, naming the file and what to do...
        std::fs::write(&vad_path, [0u8; 100]).unwrap();
        assert!(matches!(w.vad_status(&model), vad::VadFile::Damaged(_)));
        for _ in 0..2 {
            let err = w.transcribe(request(&model, speechlike())).unwrap_err();
            let TranscribeError::Load { model: m, message } = &err else {
                panic!("{err:?}")
            };
            assert_eq!(m, &vad_path);
            assert!(message.contains("install"), "{message}");
        }
        // ... and once it is replaced, the next request no longer fails on it (here: a request without a VAD
        // model goes on to Whisper, which is missing).
        std::fs::remove_file(&vad_path).unwrap();
        let err = w.transcribe(gate_only(&model, speechlike())).unwrap_err();
        std::fs::remove_dir(&dir).unwrap();
        assert!(
            matches!(&err, TranscribeError::Load { model: m, .. } if *m == model),
            "{err:?}"
        );
        let explicit = WhisperTranscriber::with_vad_model("/nonexistent/vad.bin".into()).unwrap();
        assert_eq!(
            explicit.vad_model_path(&model),
            Path::new("/nonexistent/vad.bin")
        );
    }

    #[test]
    fn the_request_names_the_vad_model() {
        // The session passes `Models::vad_path()`; it wins over the transcriber's own.
        let path = std::env::temp_dir().join(format!("vad-unit-req-{}.bin", std::process::id()));
        std::fs::write(&path, [0u8; 10]).unwrap();
        let w = WhisperTranscriber::with_vad_model("/nonexistent/vad.bin".into()).unwrap();
        let mut r = request(Path::new("/nonexistent/model.bin"), speechlike());
        r.vad = Vad::File(CheckedFile::unchecked(path.clone()));
        let err = w.transcribe(r).unwrap_err();
        std::fs::remove_file(&path).unwrap();
        assert!(
            matches!(&err, TranscribeError::Load { model, .. } if *model == path),
            "{err:?}"
        );
    }

    /// A request with no voice activity model: the energy gate alone decides before Whisper.
    fn gate_only(model: &Path, audio: Vec<f32>) -> Request {
        Request {
            vad: Vad::Off,
            ..request(model, audio)
        }
    }

    #[test]
    fn without_a_vad_model_the_gate_alone_decides() {
        // `Vad::Off` (a catalogue without a VAD entry): no VAD file is looked for, not even the transcriber's own.
        let w = WhisperTranscriber::with_vad_model("/nonexistent/vad.bin".into()).unwrap();
        let missing = Path::new("/nonexistent/model.bin");
        assert_eq!(
            w.transcribe(gate_only(missing, vec![0.0; 16_000])),
            Ok(Transcript::NoSpeech)
        );
        let err = w.transcribe(gate_only(missing, speechlike())).unwrap_err();
        assert!(
            matches!(&err, TranscribeError::Load { model, .. } if model == missing),
            "{err:?}"
        );
        assert_eq!(w.vad_loads(), 0);
    }

    #[test]
    fn a_missing_vad_model_is_a_load_error() {
        // A usable model is Whisper and VAD (design 6): without the VAD file the request fails, naming it, rather
        // than deciding no speech with the energy gate alone.
        let missing = Path::new("/nonexistent/model.bin");
        for (w, vad_path) in [
            (WhisperTranscriber::new().unwrap(), vad::model_path(missing)),
            (
                WhisperTranscriber::with_vad_model("/nonexistent/vad.bin".into()).unwrap(),
                PathBuf::from("/nonexistent/vad.bin"),
            ),
        ] {
            let err = w.transcribe(request(missing, speechlike())).unwrap_err();
            let TranscribeError::Load { model, message } = &err else {
                panic!("{err:?}")
            };
            assert_eq!(model, &vad_path);
            assert!(message.contains("not installed"), "{message}");
        }
        // Silence still needs no model at all.
        let w = WhisperTranscriber::new().unwrap();
        assert_eq!(
            w.transcribe(request(missing, vec![0.0; 16_000])),
            Ok(Transcript::NoSpeech)
        );
    }

    #[test]
    fn a_panic_does_not_end_the_transcriber() {
        let w = WhisperTranscriber::new().unwrap();
        assert!(w.send(Job::Panic));
        // The dead worker is replaced: requests keep working.
        let missing = Path::new("/nonexistent/model.bin");
        for _ in 0..3 {
            assert_eq!(
                w.transcribe(request(missing, vec![])),
                Ok(Transcript::NoSpeech)
            );
        }
        assert_eq!(w.loads(), 0);
    }

    #[test]
    fn a_cancelled_request_returns_cancelled() {
        let w = WhisperTranscriber::new().unwrap();
        let r = request(Path::new("/nonexistent/model.bin"), speechlike());
        r.cancel.cancel();
        assert_eq!(w.transcribe(r), Err(TranscribeError::Cancelled));
    }
}
