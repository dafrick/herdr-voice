#![deny(unsafe_code)]
//! The speech engine worker, `earful-transcribe` (isolate-speech-engine design 1, 5, 6, 11; ADR 0024): the process
//! the service starts to run the speech engine, so a bug the engine reaches stays in this process.
//!
//! - [`serve`]: the job loop on the channel the service passes as stdin, with `cancel` read on a thread of its own;
//! - [`engine`]: what the loop asks of an engine;
//! - [`transcribe`]: the engine, Whisper and Silero VAD through transcribe.cpp ([`whisper`], [`vad`]), with its model
//!   cache;
//! - [`cancel`]: the token a running job checks;
//! - `script` (feature `test-mode`): the test script's results in place of the engine.
//!
//! The package is `deny(unsafe_code)`, not `forbid`, by ADR 0027: the sandbox (task 3.2) adds its one `unsafe` call.
//! This version has none.

pub mod cancel;
pub mod engine;
#[cfg(feature = "test-mode")]
pub mod script;
pub mod serve;
pub mod transcribe;
pub mod vad;
pub mod whisper;

pub use cancel::Cancel;
pub use engine::{Engine, Outcome, RunError};
pub use serve::{Error, serve};
pub use transcribe::Transcribe;
