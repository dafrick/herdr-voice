//! The service's [`Transcriber`] over the worker (isolate-speech-engine task 4.1, design 1, 7): one thread of the
//! service owns the worker, starts it on first use and again after it died, sends it the model with its open file,
//! and runs each request as one whole job. Policy stays here: the energy gate before the worker, the voice activity
//! model's file, the language an English-only model is held to, the initial prompt from the vocabulary, and the
//! per-segment no-speech rule on what comes back. Test mode's scripted worker has no model and no policy
//! ([`Policy::Scripted`]): its results go through as the script gives them.

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};

use earful_engine_ipc::message::{Begin, FileKey, Mode, Role};

use super::{GRACE, SegmentResult, Spawn, Supervisor, Worker, WorkerError, key};
use crate::transcribe::{
    CheckedFile, Language, Request, TranscribeError, Transcriber, Transcript, Vad, initial_prompt,
    known_language, silence, vad,
};

/// What runs between the request and the worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    /// Earful's: the energy gate, the voice activity model, the language rule, the prompt and the no-speech rule.
    Engine,
    /// Test mode's scripted worker: no model is loaded and the results are the script's, as the in-process scripted
    /// transcriber gave them.
    #[cfg(any(test, feature = "test-mode"))]
    Scripted,
}

/// How to start the worker.
#[derive(Clone)]
pub struct Setup {
    /// The worker binary ([`super::locate`]), or why there is none: every request then fails with it.
    pub binary: Result<PathBuf, String>,
    /// The models folder (`--models`); created before the first start.
    pub models: PathBuf,
    /// More arguments (a test-mode worker's `--test-script <file>`).
    pub args: Vec<OsString>,
    /// The Earful version the worker must report.
    pub version: String,
    pub policy: Policy,
}

/// How often the worker was started and how many models it was sent.
#[derive(Debug, Default)]
struct Counts {
    starts: AtomicU64,
    loads: AtomicU64,
}

enum Job {
    Preload(CheckedFile),
    Run(Request, Sender<Result<Transcript, TranscribeError>>),
}

/// The [`Transcriber`] whose engine is the worker. Dropping it ends its thread, which kills the worker.
pub struct WorkerTranscriber {
    jobs: Sender<Job>,
    counts: Arc<Counts>,
}

impl WorkerTranscriber {
    /// A transcriber that starts its worker as `setup` says, when first needed.
    pub fn new(setup: Setup) -> std::io::Result<WorkerTranscriber> {
        let supervisor = Supervisor::new()?;
        let counts = Arc::new(Counts::default());
        let (jobs, queue) = mpsc::channel();
        let mut owner = Owner {
            setup,
            supervisor,
            counts: Arc::clone(&counts),
            worker: None,
            loaded: Vec::new(),
        };
        std::thread::Builder::new()
            .name("earful-worker-owner".into())
            .spawn(move || owner.serve(&queue))?;
        Ok(WorkerTranscriber { jobs, counts })
    }

    /// How many workers were started.
    pub fn starts(&self) -> u64 {
        self.counts.starts.load(Ordering::SeqCst)
    }

    /// How many models were sent to a worker: a model its worker already holds is not sent again.
    pub fn loads(&self) -> u64 {
        self.counts.loads.load(Ordering::SeqCst)
    }
}

impl Transcriber for WorkerTranscriber {
    fn preload(&self, model: &CheckedFile) {
        let _ = self.jobs.send(Job::Preload(model.clone()));
    }

    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError> {
        let (tx, rx) = mpsc::channel();
        if self.jobs.send(Job::Run(request, tx)).is_err() {
            return Err(stopped());
        }
        rx.recv().unwrap_or_else(|_| Err(stopped()))
    }
}

fn stopped() -> TranscribeError {
    TranscribeError::Inference("the speech engine's thread stopped".into())
}

/// What a worker holds: a model is sent again only to a worker without it (design 7's cache, kept on both sides).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Held {
    role: Role,
    file: FileKey,
    device: Option<u32>,
    threads: u32,
}

/// The thread that owns the worker.
struct Owner {
    setup: Setup,
    supervisor: Supervisor,
    counts: Arc<Counts>,
    worker: Option<Worker>,
    /// What the worker holds, and whether each is multilingual.
    loaded: Vec<(Held, bool)>,
}

impl Owner {
    fn serve(&mut self, queue: &Receiver<Job>) {
        while let Ok(job) = queue.recv() {
            match job {
                Job::Preload(model) => {
                    if self.setup.policy == Policy::Engine {
                        let _ = self.whisper(&model);
                    }
                }
                Job::Run(request, reply) => {
                    let _ = reply.send(self.transcribe(&request));
                }
            }
        }
    }

    /// The running worker, started first when there is none.
    fn worker(&mut self) -> Result<&mut Worker, TranscribeError> {
        if self.worker.is_none() {
            let binary = self
                .setup
                .binary
                .clone()
                .map_err(|why| start_failed(&why))?;
            let spawn = Spawn {
                binary,
                models: self.setup.models.clone(),
                args: self.setup.args.clone(),
                version: self.setup.version.clone(),
                stats: false,
                grace: GRACE,
                stderr: Box::new(|line: &str| eprintln!("{line}")),
            };
            let worker = Worker::start(&self.supervisor, spawn)
                .map_err(|e| TranscribeError::Inference(e.to_string()))?;
            self.counts.starts.fetch_add(1, Ordering::SeqCst);
            self.loaded.clear();
            self.worker = Some(worker);
        }
        self.worker
            .as_mut()
            .ok_or_else(|| start_failed("no worker"))
    }

    /// After a failure: a worker that was killed is dropped, so the next request starts another.
    fn forget_if_killed(&mut self) {
        if self.worker.as_ref().is_some_and(Worker::killed) {
            self.worker = None;
            self.loaded.clear();
        }
    }

    /// Sends `model` for `role` unless the worker holds it; whether it is multilingual (always false for the voice
    /// activity model).
    fn load(
        &mut self,
        role: Role,
        model: &CheckedFile,
        threads: u32,
    ) -> Result<bool, TranscribeError> {
        // The open file that was checked: the engine reads it, not whatever is at the path by then (design 7).
        let opened = model.open()?;
        let held = Held {
            role,
            file: key(opened.id()),
            device: None,
            threads,
        };
        if let Some(&(_, multilingual)) = self.loaded.iter().find(|(h, _)| *h == held) {
            return Ok(multilingual);
        }
        let loaded = self.worker()?.load(role, &opened, None, threads);
        self.forget_if_killed();
        let load_error = |message: String| TranscribeError::Load {
            model: model.path.clone(),
            message,
        };
        match loaded {
            Ok(loaded) => {
                self.counts.loads.fetch_add(1, Ordering::SeqCst);
                // One model per role: the worker drops the old one first.
                self.loaded.retain(|(h, _)| h.role != role);
                self.loaded.push((held, loaded.multilingual));
                Ok(loaded.multilingual)
            }
            Err(WorkerError::LoadFailed(message)) => Err(load_error(message)),
            Err(WorkerError::Changed) => Err(load_error(
                "the file changed while it was loaded; try again".into(),
            )),
            Err(e) => Err(TranscribeError::Inference(e.to_string())),
        }
    }

    /// The Whisper model, sent unless held; whether it is multilingual.
    fn whisper(&mut self, model: &CheckedFile) -> Result<bool, TranscribeError> {
        let threads = u32::try_from(crate::transcribe::threads()).unwrap_or(1);
        self.load(Role::Whisper, model, threads)
    }

    fn transcribe(&mut self, request: &Request) -> Result<Transcript, TranscribeError> {
        if request.cancel.is_cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        match self.setup.policy {
            Policy::Engine => self.engine(request),
            #[cfg(any(test, feature = "test-mode"))]
            Policy::Scripted => self.scripted(request),
        }
    }

    /// One whole job; the worker is dropped when it died with it.
    fn job(
        &mut self,
        begin: Begin,
        audio: &[f32],
        request: &Request,
    ) -> Result<Vec<SegmentResult>, TranscribeError> {
        // Back to the 16-bit samples the recording was made of (`Recording::to_f32`'s inverse).
        let samples: Vec<i16> = audio
            .iter()
            .map(|&s| crate::audio::convert::to_i16(s))
            .collect();
        let ran = self.worker()?.run(begin, &samples, &request.cancel);
        self.forget_if_killed();
        ran.map_err(|e| match e {
            WorkerError::Cancelled => TranscribeError::Cancelled,
            WorkerError::Failed(message) => TranscribeError::Inference(message),
            e => TranscribeError::Inference(e.to_string()),
        })
    }

    fn engine(&mut self, request: &Request) -> Result<Transcript, TranscribeError> {
        if !silence::has_sound(&request.audio) {
            return Ok(Transcript::NoSpeech);
        }
        let vad = match &request.vad {
            Vad::Off => false,
            Vad::File(file) => {
                self.voice_activity(file)?;
                true
            }
            #[cfg(any(test, feature = "test-mode"))]
            Vad::Own => {
                self.voice_activity(&CheckedFile::unchecked(vad::model_path(
                    &request.model.path,
                )))?;
                true
            }
        };
        let multilingual = self.whisper(&request.model)?;
        // An English-only model always transcribes English (speech-transcription spec, "Language").
        let language = match (&request.language, multilingual) {
            (_, false) => Some("en".to_owned()),
            (Language::Auto, true) => None,
            (Language::Code(code), true) if known_language(code) => Some(code.clone()),
            (Language::Code(code), true) => {
                return Err(TranscribeError::Inference(format!(
                    "unknown language {code:?}"
                )));
            }
        };
        let begin = Begin {
            job: 0,
            mode: Mode::Whole,
            language,
            prompt: initial_prompt(&request.vocabulary),
            vad,
        };
        let results = self.job(begin, &request.audio, request)?;
        // The per-segment rule measures each segment against the sound threshold of the whole recording.
        let threshold = silence::sound_threshold(&request.audio);
        let Some(SegmentResult::Speech(segment)) = results.into_iter().next() else {
            return Ok(Transcript::NoSpeech);
        };
        let len = request.audio.len();
        let (start, end) = (
            (segment.span.start as usize).min(len),
            (segment.span.end as usize).min(len),
        );
        let heard = &request.audio[start..end.max(start)];
        let segments: Vec<silence::Segment> = segment
            .pieces
            .into_iter()
            .map(|p| silence::Segment {
                text: p.text,
                start: (p.start as usize).saturating_sub(start),
                end: (p.end as usize).saturating_sub(start),
            })
            .collect();
        Ok(silence::decide(&segments, heard, threshold))
    }

    /// The voice activity model, sent unless held; a missing file is a load error, as before the worker.
    fn voice_activity(&mut self, file: &CheckedFile) -> Result<(), TranscribeError> {
        if vad::check_file(&file.path) == vad::VadFile::Missing {
            return Err(TranscribeError::Load {
                model: file.path.clone(),
                message: "the voice activity model is not installed; install a model to add it"
                    .into(),
            });
        }
        self.load(Role::Vad, file, 1).map(drop)
    }

    #[cfg(any(test, feature = "test-mode"))]
    fn scripted(&mut self, request: &Request) -> Result<Transcript, TranscribeError> {
        let begin = Begin {
            job: 0,
            mode: Mode::Whole,
            language: None,
            prompt: None,
            vad: false,
        };
        // A job without audio gets no reply but `done`; the scripted transcriber answered every request.
        let audio: &[f32] = if request.audio.is_empty() {
            &[0.0]
        } else {
            &request.audio
        };
        match self.job(begin, audio, request)?.into_iter().next() {
            // The scripted worker sends a line a piece, since a reply holds no control characters.
            Some(SegmentResult::Speech(segment)) => Ok(Transcript::Text(
                segment
                    .pieces
                    .into_iter()
                    .map(|p| p.text)
                    .collect::<Vec<_>>()
                    .join("\n"),
            )),
            _ => Ok(Transcript::NoSpeech),
        }
    }
}

fn start_failed(why: &str) -> TranscribeError {
    TranscribeError::Inference(format!("the speech engine could not start: {why}"))
}
