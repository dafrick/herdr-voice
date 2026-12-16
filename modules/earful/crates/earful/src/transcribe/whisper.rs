//! The Whisper backend: whisper.cpp through whisper-rs (ADR 0014), on one dedicated worker thread that owns the
//! loaded model and its decoding state and keeps them warm across sessions (design 3).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;

use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
};

use super::silence::{self, Segment};
use super::{Language, Request, TranscribeError, Transcriber, Transcript, prompt};

/// The compute backend this build uses, as `hello` reports it: `vulkan` or `cpu`.
pub fn backend() -> &'static str {
    if cfg!(feature = "vulkan") {
        "vulkan"
    } else {
        "cpu"
    }
}

/// Whether whisper.cpp knows `code` as a language (for config validation).
pub fn known_language(code: &str) -> bool {
    !code.contains('\0') && whisper_rs::get_lang_id(code).is_some()
}

enum Job {
    Load(PathBuf),
    Run(Request, Sender<Result<Transcript, TranscribeError>>),
}

/// Whisper on its own worker thread. Jobs run one at a time, in order; the last model stays loaded until the
/// transcriber is dropped.
pub struct WhisperTranscriber {
    jobs: Mutex<Option<Sender<Job>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl WhisperTranscriber {
    /// Starts the worker thread. Loads nothing yet.
    pub fn new() -> Result<Self, TranscribeError> {
        // Route whisper.cpp's and ggml's logging through whisper-rs, which drops it: it can print fragments of the
        // transcript, and nothing may log transcript text (speech-transcription spec).
        whisper_rs::install_logging_hooks();
        let (tx, rx) = mpsc::channel();
        let worker = std::thread::Builder::new()
            .name("earful-whisper".into())
            .spawn(move || Worker::default().run(&rx))
            .map_err(|e| {
                TranscribeError::Inference(format!("cannot start the Whisper thread: {e}"))
            })?;
        Ok(Self {
            jobs: Mutex::new(Some(tx)),
            worker: Mutex::new(Some(worker)),
        })
    }

    fn send(&self, job: Job) -> bool {
        self.jobs
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|tx| tx.send(job).is_ok()))
            .unwrap_or(false)
    }
}

impl Drop for WhisperTranscriber {
    fn drop(&mut self) {
        if let Ok(mut g) = self.jobs.lock() {
            g.take();
        }
        if let Some(h) = self.worker.lock().ok().and_then(|mut g| g.take()) {
            let _ = h.join();
        }
    }
}

impl Transcriber for WhisperTranscriber {
    fn preload(&self, model: &Path) {
        self.send(Job::Load(model.to_owned()));
    }

    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError> {
        let (tx, rx) = mpsc::channel();
        if !self.send(Job::Run(request, tx)) {
            return Err(TranscribeError::Inference(
                "the Whisper thread stopped".into(),
            ));
        }
        rx.recv().unwrap_or_else(|_| {
            Err(TranscribeError::Inference(
                "the Whisper thread stopped".into(),
            ))
        })
    }
}

struct Loaded {
    path: PathBuf,
    multilingual: bool,
    eot: whisper_rs::WhisperTokenId,
    state: WhisperState,
}

#[derive(Default)]
struct Worker {
    loaded: Option<Loaded>,
    /// The last load failure, kept so a failed preload is reported once by the next run instead of retried.
    failed: Option<(PathBuf, String)>,
}

impl Worker {
    fn run(mut self, jobs: &Receiver<Job>) {
        while let Ok(job) = jobs.recv() {
            match job {
                Job::Load(path) => {
                    let _ = self.ensure(&path);
                }
                Job::Run(request, reply) => {
                    let result = self.transcribe(request);
                    let _ = reply.send(result);
                }
            }
        }
    }

    fn ensure(&mut self, path: &Path) -> Result<&mut Loaded, TranscribeError> {
        if self.loaded.as_ref().is_none_or(|l| l.path != path) {
            if let Some((failed, message)) = &self.failed
                && failed == path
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
            match load(path) {
                Ok(l) => self.loaded = Some(l),
                Err(message) => {
                    self.failed = Some((path.to_owned(), message.clone()));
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

    fn transcribe(&mut self, request: Request) -> Result<Transcript, TranscribeError> {
        if !silence::has_sound(&request.audio) {
            return Ok(Transcript::NoSpeech);
        }
        let loaded = self.ensure(&request.model)?;
        // An English-only model always transcribes English (speech-transcription spec, "Language").
        let language = match (&request.language, loaded.multilingual) {
            (_, false) => Some("en"),
            (Language::Auto, true) => None,
            (Language::Code(code), true) => Some(code.as_str()),
        };
        if let Some(code) = language
            && !known_language(code)
        {
            return Err(TranscribeError::Inference(format!(
                "unknown language {code:?}"
            )));
        }
        let prompt = prompt::initial_prompt(&request.vocabulary);
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 5 });
        params.set_n_threads(threads());
        params.set_language(Some(language.unwrap_or("auto")));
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
        if let Some(p) = &prompt {
            params.set_initial_prompt(p);
        }
        loaded
            .state
            .full(params, &request.audio)
            .map_err(|e| TranscribeError::Inference(e.to_string()))?;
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
        Ok(silence::decide(&segments))
    }
}

impl Loaded {
    /// The end-of-text token: ids from here on are special tokens (timestamps, language, task).
    fn state_eot(&self) -> whisper_rs::WhisperTokenId {
        self.eot
    }
}

fn load(path: &Path) -> Result<Loaded, String> {
    if !path.is_file() {
        return Err("the file does not exist".into());
    }
    let mut cparams = WhisperContextParameters::new();
    cparams.use_gpu(cfg!(feature = "vulkan"));
    let ctx = WhisperContext::new_with_params(path, cparams).map_err(|e| e.to_string())?;
    let multilingual = ctx.is_multilingual();
    let eot = ctx.token_eot();
    let state = ctx.create_state().map_err(|e| e.to_string())?;
    Ok(Loaded {
        path: path.to_owned(),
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
            model: model.to_owned(),
            audio,
            language: Language::Auto,
            vocabulary: vec![],
        }
    }

    #[test]
    fn languages() {
        assert!(known_language("en"));
        assert!(known_language("de"));
        assert!(!known_language("xx"));
        assert!(!known_language("e\0n"));
        assert_eq!(
            backend(),
            if cfg!(feature = "vulkan") {
                "vulkan"
            } else {
                "cpu"
            }
        );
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
        w.preload(missing);
        for _ in 0..2 {
            let err = w.transcribe(request(missing, speechlike())).unwrap_err();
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
        let result = w.transcribe(request(&path, speechlike()));
        std::fs::remove_file(&path).unwrap();
        assert!(
            matches!(result, Err(TranscribeError::Load { .. })),
            "{result:?}"
        );
    }
}
