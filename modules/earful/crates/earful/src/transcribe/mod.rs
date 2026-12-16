//! The `transcribe` stage (ADR 0014, ADR 0015, design 5): 16 kHz mono audio in, text or "no speech" out, behind
//! the [`Transcriber`] trait. [`WhisperTranscriber`] is the real backend; in tests and test mode a
//! [`ScriptedTranscriber`] returns scripted results instead.

mod prompt;
#[cfg(any(test, feature = "test-mode"))]
pub mod script;
pub mod silence;
pub mod vad;
mod whisper;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

pub use prompt::initial_prompt;
#[cfg(any(test, feature = "test-mode"))]
pub use script::{Script, ScriptClipboard, ScriptedTranscriber};
pub use whisper::{WhisperTranscriber, backend, known_language};

/// The language to transcribe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Language {
    /// Detect the spoken language.
    Auto,
    /// An ISO 639-1 code such as `en` or `de`.
    Code(String),
}

impl Language {
    /// Reads the config's `language` value: `auto` or a code.
    pub fn from_config(language: &str) -> Self {
        if language == "auto" {
            Self::Auto
        } else {
            Self::Code(language.to_owned())
        }
    }
}

/// Cancels a transcription: the running inference stops at its next step (whisper's abort callback) and the
/// request returns [`TranscribeError::Cancelled`]. Clones share the flag.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    /// A token not yet cancelled.
    pub fn new() -> Self {
        Self::default()
    }

    /// Cancels the request; it can no longer succeed.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }

    /// Whether [`cancel`](CancelToken::cancel) was called.
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

/// One transcription job: a whole recording in this change (one segment per recording, design 13).
#[derive(Debug, Clone)]
pub struct Request {
    /// The model file to use. The transcriber loads it if another or none is loaded.
    pub model: PathBuf,
    /// 16 kHz mono samples in [-1, 1].
    pub audio: Vec<f32>,
    /// The spoken language.
    pub language: Language,
    /// Terms to bias recognition toward (the config's `vocabulary`).
    pub vocabulary: Vec<String>,
    /// The voice activity model to use.
    pub vad: Vad,
    /// Cancels this request (the session was cancelled, or the service is stopping).
    pub cancel: CancelToken,
}

/// Which voice activity model a request uses (design 18).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Vad {
    /// The transcriber's own: the one it was made with, or the catalogue's file next to the Whisper model.
    #[default]
    Own,
    /// This file: `Models::vad_path()`, the catalogue's companion in the models folder.
    File(PathBuf),
    /// None: the energy gate alone decides before Whisper. Only for a catalogue without a VAD entry (the test
    /// catalogues); Earful's own catalogue always has one, and a missing file there is a load error instead.
    Off,
}

/// What a recording held.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Transcript {
    /// Recognised text, trimmed, before the replacement rules.
    Text(String),
    /// No speech: the outcome is `no_speech` and nothing is delivered.
    NoSpeech,
}

/// Why transcription failed. Both map to outcome `error_model`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranscribeError {
    /// The model file could not be loaded (missing, corrupt, out of memory).
    Load {
        /// The model file.
        model: PathBuf,
        /// What went wrong.
        message: String,
    },
    /// Inference failed or the worker stopped.
    Inference(String),
    /// The request was cancelled through its [`CancelToken`]; there is no result.
    Cancelled,
}

impl std::fmt::Display for TranscribeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Load { model, message } => {
                write!(f, "cannot load model {}: {message}", model.display())
            }
            Self::Inference(message) => write!(f, "transcription failed: {message}"),
            Self::Cancelled => f.write_str("transcription cancelled"),
        }
    }
}

impl std::error::Error for TranscribeError {}

/// Turns audio into text. Implementations are shared between sessions and keep their model warm.
pub trait Transcriber: Send + Sync {
    /// Starts loading `model` in the background if it is not loaded yet, and returns at once. Call it when a
    /// recording starts, so a cold load overlaps with speech (design 3). Load errors surface in the next
    /// [`transcribe`](Transcriber::transcribe).
    fn preload(&self, model: &Path);

    /// Transcribes one recording. Blocks until done: call it from a blocking thread. Requests run one at a time,
    /// in order.
    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError>;
}
