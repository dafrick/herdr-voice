//! The version Earful reports (`earful version`, `hello`). A release build reports the crate's version. A
//! test-mode build (ADR 0021) reports a fixed one, from the test script's `earful_version` (default
//! `transcribe::script::DEFAULT_EARFUL_VERSION`), so what journeys show stays the same when the crate's version
//! changes. Test mode is never in a release build (`just release-features-check`).

/// The version this process reports. In a test-mode build, the script named by `EARFUL_TEST_SCRIPT` sets it; a
/// script that is missing or invalid gives the default (`serve` reports such a script itself).
#[cfg(not(feature = "test-mode"))]
pub fn reported() -> String {
    env!("CARGO_PKG_VERSION").into()
}

/// The version this process reports (test mode).
#[cfg(feature = "test-mode")]
pub fn reported() -> String {
    use crate::transcribe::script::{DEFAULT_EARFUL_VERSION, Script};
    std::env::var_os("EARFUL_TEST_SCRIPT")
        .and_then(|file| Script::load(std::path::Path::new(&file)).ok())
        .map_or_else(|| DEFAULT_EARFUL_VERSION.into(), |s| s.reported_version())
}
