#![deny(unsafe_code)]
#![deny(
    clippy::undocumented_unsafe_blocks,
    clippy::multiple_unsafe_ops_per_block
)]
//! The speech engine worker, `earful-transcribe` (isolate-speech-engine design 1, 5, 6, 11; ADR 0024): the process
//! the service starts to run the speech engine, so a bug the engine reaches stays in this process.
//!
//! - [`serve`]: the job loop on the channel the service passes as stdin, with `cancel` read on a thread of its own;
//! - [`engine`]: what the loop asks of an engine;
//! - [`transcribe`]: the engine, Whisper and Silero VAD through transcribe.cpp ([`whisper`], [`vad`]), with its model
//!   cache;
//! - [`cancel`]: the token a running job checks;
//! - [`sandbox`]: the safe steps of the worker's confinement (design 2, 3), which the binary runs first;
//! - [`landlock_rules`]: Landlock (design 4), after them, with the Vulkan build's rows from [`gpu`];
//! - [`seccomp`]: the system call filter (design 2a), installed last;
//! - `script` (feature `test-mode`): the test script's results in place of the engine;
//! - `self_test` (feature `test-mode`): the sandbox self-test of design 12.
//!
//! The package is `deny(unsafe_code)`, not `forbid`, by ADR 0027: its one `unsafe` call, the close of inherited
//! descriptors, is in the binary. The library has none.

pub mod cancel;
pub mod cpu;
pub mod engine;
pub mod gpu;
pub mod landlock_rules;
pub mod sandbox;
#[cfg(feature = "test-mode")]
pub mod script;
pub mod seccomp;
#[cfg(feature = "test-mode")]
pub mod self_test;
pub mod serve;
pub mod transcribe;
pub mod vad;
pub mod whisper;

pub use cancel::Cancel;
pub use engine::{Engine, Outcome, RunError};
pub use serve::{Error, serve};
pub use transcribe::Transcribe;
