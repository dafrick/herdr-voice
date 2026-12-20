# Spec Delta

## Purpose

How every build of Earful passes its settings to the speech engine's bundled ggml, and what a release proves about
the result before it ships.

## ADDED Requirements

### Requirement: Engine build settings come only from the build
Every build of Earful (release, development, CI and the Nix package) SHALL pass the engine's CMake settings through
`TRANSCRIBE_CMAKE_ARGS`, set by the build itself, with `GGML_NATIVE` off. A release build SHALL NOT receive
`TRANSCRIBE_DIR`, `TRANSCRIBE_CMAKE_ARGS` or `CMAKE_ARGS` from the environment it is started in, and SHALL NOT run
bindgen.

#### Scenario: A stray engine variable in the shell
- **GIVEN** a shell with `TRANSCRIBE_DIR`, `TRANSCRIBE_CMAKE_ARGS=-DGGML_NATIVE=ON` and `CMAKE_ARGS` set
- **WHEN** the release builds a variant
- **THEN** the build's environment holds the variant's own `TRANSCRIBE_CMAKE_ARGS` with `-DGGML_NATIVE=OFF`, and
  neither `TRANSCRIBE_DIR` nor `CMAKE_ARGS`

#### Scenario: A development build
- **WHEN** Earful is built with `cargo build` in the dev shell on x86_64
- **THEN** the engine's ggml is built for x86-64-v3, not for the build machine's own CPU

### Requirement: The release proves each variant's CPU level
A release build SHALL fail when the engine's ggml in the baseline variant holds any AVX instruction, or when the v3
variant's holds none. `earful version --json` SHALL report the CPU features each variant was built for.

#### Scenario: The baseline built with AVX
- **GIVEN** a baseline build whose engine was built with AVX enabled
- **WHEN** the release checks the variant
- **THEN** it fails, naming the variant and the instructions found

### Requirement: No release ships whisper-rs
The release build and the release dry run SHALL refuse to build when the resolved dependency graph of a release
target holds `whisper-rs` or `whisper-rs-sys`, a package named `whisper-rs-*` (a renamed fork) or a package
whose `links` key is `whisper` (a vendored copy of the bindings), with an error that names the switch to transcribe-cpp
(`switch-to-transcribe-cpp`). The refusal SHALL come before anything is built.

#### Scenario: A release before the switch
- **GIVEN** `Cargo.lock` resolves `whisper-rs` for Earful
- **WHEN** the release build or the release dry run starts
- **THEN** it fails before building, saying that no release ships whisper-rs until `switch-to-transcribe-cpp`
  lands

#### Scenario: A release after the switch
- **GIVEN** `Cargo.lock` holds neither `whisper-rs` nor `whisper-rs-sys`
- **WHEN** the release dry run starts
- **THEN** the gate passes and the build goes on

### Requirement: aarch64 before release
No Earful release SHALL ship a new speech engine, or a new version of it, before its aarch64 build has passed the
release's ELF check and smoke test and the model tests in CI.

#### Scenario: The switch's pull request
- **WHEN** the pull request that switches the engine is ready to merge
- **THEN** the release workflow's dry run has passed on x86_64 and aarch64, and the model tests have run on aarch64
