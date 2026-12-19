# Spec Delta

## REMOVED Requirements

### Requirement: Baseline and v3 builds use the shipped bindings
**Reason**: whisper-rs-sys leaves Earful with the switch to transcribe-cpp, whose -sys crate ships its bindings for
every variant and never runs bindgen.
**Migration**: `repo/speech-engine-build`, "Engine build settings come only from the build", says no release build
runs bindgen.
