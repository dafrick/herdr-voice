//! Real-model tests (add-voice-dictation design 16): real Whisper and Silero VAD models on recorded speech and
//! noise, in the engine and in the service. They are skipped unless `EARFUL_MODEL_TEST=1`; then they use the files
//! in `$XDG_CACHE_HOME/earful-test-models/`, downloading and checking those that are missing. `just test` never
//! sets the flag, so it never downloads anything. `just model-test` fetches the models and runs them all; the
//! service's tests need the `test-mode` feature.

mod accuracy;
mod common;
mod engine;
#[cfg(feature = "test-mode")]
mod failures;
/// The local model server for the download tests.
#[cfg(feature = "test-mode")]
#[path = "../../crates/earful/tests/fixture_http/mod.rs"]
#[expect(
    dead_code,
    reason = "the download tests use only some of the fixture server"
)]
mod fixture_http;
mod noise;
#[cfg(feature = "test-mode")]
mod service;
/// The service tests' WebSocket helpers and private folders.
#[cfg(feature = "test-mode")]
#[path = "../../crates/earful/tests/common/mod.rs"]
#[expect(
    dead_code,
    reason = "the service tests use only some of the shared helpers"
)]
mod svc_common;
