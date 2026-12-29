//! Earful: the dictation service and its CLI in one crate (design 1). The service shell (server, runtime
//! folder, events, CLI), the session engine, the engine's stages (audio capture, transcription, text rules) and
//! the sinks are its modules.
#![forbid(unsafe_code)]

pub mod audio;
pub mod cli;
pub mod client;
pub mod config;
pub mod events;
/// The hang ceiling and the fakes that block forever, shared with the service tests.
#[cfg(test)]
#[path = "../tests/common/hang.rs"]
pub(crate) mod hang;
pub mod jsonrpc;
pub mod log;
pub mod models;
pub mod output;
pub mod paths;
pub mod runtime;
/// A test's own folder in TMPDIR, removed when dropped, shared with the service tests.
#[cfg(test)]
#[path = "../tests/common/scratch.rs"]
pub(crate) mod scratch;
pub mod serve;
pub mod server;
pub mod session;
pub mod sink;
pub mod text;
pub mod transcribe;
pub mod variant;
pub mod version;
pub mod worker;
