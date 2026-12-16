//! Earful: the dictation service and its CLI in one crate (design 1). The service shell (server, runtime
//! folder, events, CLI) lives here; the engines (audio, transcription, sessions, sinks) join as their own modules.
#![forbid(unsafe_code)]

pub mod cli;
pub mod client;
pub mod config;
pub mod events;
pub mod jsonrpc;
pub mod output;
pub mod paths;
pub mod runtime;
pub mod serve;
pub mod server;
