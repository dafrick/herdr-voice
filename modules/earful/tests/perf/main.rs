//! Nightly performance measurements (nightly-performance design 5): each test measures one metric and records
//! the median of its samples as one line of `EARFUL_PERF_OUT`. They are skipped unless `EARFUL_PERF=1`; `just
//! test` never sets it. `just perf-run` builds them in release mode and runs them five times, one test at a time.
// The service's test mode gives the scripted microphone and transcriber the measurements drive.
#![cfg(feature = "test-mode")]

mod dictation;
/// The local HTTP server of the model download tests.
#[path = "../../crates/earful/tests/fixture_http/mod.rs"]
#[expect(
    dead_code,
    reason = "the download measurement uses one behaviour of the fixture"
)]
mod fixture_http;
mod lifecycle;
mod measure;
mod metric;
mod models;
/// The service tests' WebSocket helpers and private folders.
#[path = "../../crates/earful/tests/common/mod.rs"]
#[expect(
    dead_code,
    reason = "the measurements use only some of the shared helpers"
)]
mod svc_common;
mod worker;
