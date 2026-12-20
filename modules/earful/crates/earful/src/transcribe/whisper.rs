//! The Whisper backend: whisper.cpp through whisper-rs (ADR 0014), on one dedicated worker thread that owns the
//! loaded model and its decoding state and keeps them warm across sessions (design 3).

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
};

use super::silence::{self, Segment};
use super::vad;
use super::{
    CheckedFile, FileId, Language, Request, TranscribeError, Transcriber, Transcript, Vad, prompt,
};

/// Whether whisper.cpp knows `code` as a language (for config validation).
pub fn known_language(code: &str) -> bool {
    !code.contains('\0') && whisper_rs::get_lang_id(code).is_some()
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
    /// Whisper inferences stopped by the abort callback.
    aborts: AtomicU64,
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
        // Route whisper.cpp's and ggml's logging through whisper-rs, which drops it: it can print fragments of the
        // transcript, and nothing may log transcript text (speech-transcription spec).
        whisper_rs::install_logging_hooks();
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

    /// How many Whisper inferences a cancel stopped through whisper's abort callback (rather than letting them run
    /// to the end).
    pub fn aborts(&self) -> u64 {
        self.shared.aborts.load(Ordering::Relaxed)
    }

    /// How many times the decoding settings were built: once per language and vocabulary in a row, since
    /// whisper-rs leaks the copies of them it makes for C.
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
                params: ParamsCache::new(pinned_threads(&shared)),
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
    eot: whisper_rs::WhisperTokenId,
    state: WhisperState,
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
    shared: Arc<Shared>,
}

/// The decoding settings for the last language and initial prompt, kept for the worker's lifetime. whisper-rs
/// 0.16's `set_language` and `set_initial_prompt` copy their string into a `CString` that is never freed (it
/// keeps only the raw pointer, and `FullParams` has no `Drop`). Built for every request, that leaked the language
/// (a 3-5 byte string, one 32-byte allocation with glibc) and the whole prompt (up to 100 terms of 80 characters,
/// about 8 KiB of ASCII and up to 32 KiB of other scripts) per dictation that reached Whisper. Building them once
/// and cloning per request (a clone copies the pointers, which stay valid as nothing frees them) leaks one copy per
/// change of language or vocabulary instead (design 18).
struct ParamsCache {
    last: Option<(&'static str, Option<String>, FullParams<'static, 'static>)>,
    /// Settings built so far.
    builds: u64,
    /// Whisper's thread count.
    threads: i32,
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

impl ParamsCache {
    /// No settings yet; Whisper gets `threads`, or the machine's ([`threads`]).
    fn new(threads: Option<i32>) -> Self {
        Self {
            last: None,
            builds: 0,
            threads: threads.unwrap_or_else(self::threads),
        }
    }

    /// The settings for `language` (whisper's own code or `auto`) and `prompt`, without the abort callback.
    fn get(
        &mut self,
        language: &'static str,
        prompt: Option<&str>,
    ) -> FullParams<'static, 'static> {
        if let Some((l, p, params)) = &self.last
            && *l == language
            && p.as_deref() == prompt
        {
            return params.clone();
        }
        self.builds += 1;
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 5 });
        params.set_n_threads(self.threads);
        params.set_language(Some(language));
        params.set_detect_language(false);
        params.set_translate(false);
        params.set_no_context(true);
        params.set_suppress_blank(true);
        params.set_suppress_nst(true);
        params.set_no_speech_thold(silence::NO_SPEECH_THRESHOLD);
        params.set_logprob_thold(silence::LOGPROB_THRESHOLD);
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        if let Some(p) = prompt {
            params.set_initial_prompt(p);
        }
        self.last = Some((language, prompt.map(str::to_owned), params.clone()));
        params
    }
}

/// `code` as whisper.cpp's own `'static` language code (`None`: auto-detect, as `"auto"`), or `None` when whisper
/// does not know it.
fn static_language(code: Option<&str>) -> Option<&'static str> {
    match code {
        None => Some("auto"),
        Some(code) if !code.contains('\0') => {
            whisper_rs::get_lang_id(code).and_then(whisper_rs::get_lang_str)
        }
        Some(_) => None,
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
            match load(path, &opened.engine_path(), file) {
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
        let mut params = self.params.get(language, prompt.as_deref());
        if self.params.builds != builds {
            shared.param_builds.fetch_add(1, Ordering::Relaxed);
        }
        let loaded = self
            .loaded
            .as_mut()
            .ok_or_else(|| TranscribeError::Inference("no model loaded".into()))?;
        // Cancel through whisper's abort callback, which whisper.cpp polls after each encoder and decoder step
        // (from one thread at a time). whisper-rs 0.16's `set_abort_callback_safe` is sound only for one closure
        // type: it stores a `Box<Box<dyn FnMut() -> bool>>` as the user data and its trampoline reads it back as
        // the closure type `F`, so `F` must itself be `Box<dyn FnMut() -> bool>` (any other `F` would be read as
        // the wrong type). It also never frees it: each inference that reaches `full` leaks three allocations (the
        // outer box, the `Box<dyn FnMut>` in it and the closure) and one strong count each of `Arc<Shared>` and of
        // the cancel token's `Arc`, so neither is freed after the transcriber is dropped. An estimated (not
        // measured) 60-80 bytes per dictation, bounded by one per inference; the gate's and the VAD's "no speech"
        // leak nothing. Accepted until whisper-rs frees it.
        let abort: Box<dyn FnMut() -> bool> = {
            let shared = Arc::clone(&shared);
            let token = request.cancel.clone();
            let mut counted = false;
            Box::new(move || {
                let stop = request_cancelled(&shared, &token);
                if stop && !counted {
                    counted = true;
                    shared.aborts.fetch_add(1, Ordering::Relaxed);
                }
                stop
            })
        };
        params.set_abort_callback_safe::<_, Box<dyn FnMut() -> bool>>(Some(abort));
        shared.inferences.fetch_add(1, Ordering::Relaxed);
        let result = loaded.state.full(params, audio);
        if cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        result.map_err(|e| TranscribeError::Inference(e.to_string()))?;
        let eot = loaded.state_eot();
        let segments: Vec<Segment> = loaded
            .state
            .as_iter()
            .map(|s| {
                let text = s.to_str_lossy().map(|t| t.into_owned()).unwrap_or_default();
                let logprobs: Vec<f32> = (0..s.n_tokens())
                    .filter_map(|i| s.get_token(i))
                    .filter(|t| t.token_id() < eot)
                    .map(|t| t.token_probability().max(f32::MIN_POSITIVE).ln())
                    .collect();
                let avg_logprob = if logprobs.is_empty() {
                    0.0
                } else {
                    logprobs.iter().sum::<f32>() / logprobs.len() as f32
                };
                Segment {
                    text,
                    no_speech: s.no_speech_probability(),
                    avg_logprob,
                }
            })
            .collect();
        #[cfg(any(test, feature = "test-mode"))]
        {
            *shared.trace.lock().unwrap_or_else(|e| e.into_inner()) = segments
                .iter()
                .map(|s| silence::Decision {
                    segment: s.clone(),
                    kept: silence::keeps(s),
                })
                .collect();
        }
        Ok(silence::decide(&segments))
    }
}

impl Loaded {
    /// The end-of-text token: ids from here on are special tokens (timestamps, language, task).
    fn state_eot(&self) -> whisper_rs::WhisperTokenId {
        self.eot
    }
}

fn request_cancelled(shared: &Shared, token: &super::CancelToken) -> bool {
    token.is_cancelled() || shared.shutdown.load(Ordering::Acquire)
}

/// Loads the model at `path` from `source` (the open file [`CheckedFile::open`] checked); `file` is its identity,
/// taken before reading it, so a file replaced during the load is loaded again by the next request.
fn load(path: &Path, source: &Path, file: Option<FileId>) -> Result<Loaded, String> {
    if !source.is_file() {
        return Err("the file does not exist".into());
    }
    let mut cparams = WhisperContextParameters::new();
    cparams.use_gpu(cfg!(feature = "vulkan"));
    let ctx = WhisperContext::new_with_params(source, cparams).map_err(|e| e.to_string())?;
    let multilingual = ctx.is_multilingual();
    let eot = ctx.token_eot();
    let state = ctx.create_state().map_err(|e| e.to_string())?;
    Ok(Loaded {
        path: path.to_owned(),
        file,
        multilingual,
        state,
        eot,
    })
}

/// Threads for inference: the machine's cores, at most 8 (more rarely helps whisper.cpp).
fn threads() -> i32 {
    std::thread::available_parallelism().map_or(4, |n| n.get().min(8) as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let mut cache = ParamsCache::new(None);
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
    fn pinned_threads_reach_the_decoding_settings() {
        assert_eq!(ParamsCache::new(Some(3)).threads, 3);
        assert_eq!(ParamsCache::new(None).threads, threads());
    }

    #[test]
    fn a_failed_load_is_kept_only_for_the_same_file() {
        // A load fails (no file yet); then a file appears at the path. The next request tries that file instead
        // of reporting the old failure: here it is not a model either, so whisper.cpp's own error comes back.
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
