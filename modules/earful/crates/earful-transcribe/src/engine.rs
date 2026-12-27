//! What the job loop asks of an engine (design 1: the worker is mechanism). An engine loads a model from the open
//! file the service checked, and runs one closed segment of a job's audio. Policy (the energy gate, the language
//! and prompt rules, the per-segment no-speech rule) stays in the service.

use std::os::fd::OwnedFd;

use earful_engine_ipc::message::{Begin, Load, Loaded, Piece, Span};

use crate::Cancel;

/// What one closed segment held. Times are in samples from the segment's first sample; the loop moves them to the
/// job's and clamps them to the segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The speech span the voice activity model found (the whole segment without it) and Whisper's segments.
    Speech {
        span: Span,
        pieces: Vec<Piece>,
    },
    NoSpeech,
}

/// Why a segment has no outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunError {
    /// The engine failed; the message goes to the service, which shows it as `error_model`.
    Failed(String),
    /// The job's [`Cancel`] was set.
    Cancelled,
}

/// A speech engine behind the channel.
pub trait Engine {
    /// Loads the model for `load` from `file`, the open file the service checked; the same key as the model
    /// loaded costs nothing (design 7). The error is the message of `load_failed`.
    fn load(&mut self, load: &Load, file: OwnedFd) -> Result<Loaded, String>;

    /// Runs one closed segment of `job`: `audio` is its 16 kHz samples.
    fn run(&mut self, job: &Begin, audio: &[i16], cancel: &Cancel) -> Result<Outcome, RunError>;
}

/// A build with no engine: every load and every job fails with a message that says so. The engine moves into the
/// worker in task 3.1b; until then only the test-mode worker transcribes.
#[derive(Debug, Default)]
pub struct Unavailable;

/// The message of [`Unavailable`]'s failures.
pub const NO_ENGINE: &str = "this build of earful-transcribe has no speech engine";

impl Engine for Unavailable {
    fn load(&mut self, _load: &Load, _file: OwnedFd) -> Result<Loaded, String> {
        Err(NO_ENGINE.into())
    }

    fn run(&mut self, _job: &Begin, _audio: &[i16], _cancel: &Cancel) -> Result<Outcome, RunError> {
        Err(RunError::Failed(NO_ENGINE.into()))
    }
}
