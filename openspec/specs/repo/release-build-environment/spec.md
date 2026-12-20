# repo/release-build-environment Specification

## Purpose
What a release build of Earful may take from the machine it runs on, and which sources and bindings it builds from.

## Requirements

### Requirement: Release builds see only an allowlisted environment
A release build SHALL run with only the variables on an allowlist, plus the ones the build sets itself. The
allowlist SHALL name each variable or a pattern that holds no compiler or linker flags. Any other variable, such as
`RUSTC_WRAPPER`, `RUSTFLAGS`, `CC`, `CFLAGS`, `NIX_CFLAGS_COMPILE`, `CMAKE_*`, `GGML_*`, `WHISPER_*`, `AWS_LC_SYS_*` or
`OPENSSL_*`, SHALL NOT reach it. The build SHALL set `GGML_CCACHE=OFF` and SHALL keep git from looking above its
build folder.

#### Scenario: A stray variable in the shell
- **GIVEN** a shell with `RUSTC_WRAPPER`, `NIX_CFLAGS_COMPILE`, `OPENSSL_DIR` and `AWS_LC_SYS_STATIC` set
- **WHEN** the release builds a variant
- **THEN** none of them is in the build's environment, and `PATH` and `HOME` are

### Requirement: The bundled AWS-LC is always used
Every build of Earful (release, development, CI and the Nix package) SHALL build AWS-LC from the source bundled
in aws-lc-sys and SHALL NOT link a system AWS-LC or OpenSSL. A release build that reports a system AWS-LC SHALL fail.

#### Scenario: A system AWS-LC is installed
- **GIVEN** a machine with AWS-LC on the pkg-config path, and a shell with `AWS_LC_SYS_USE_SYSTEM=1`
- **WHEN** Earful is built
- **THEN** the build output has no "Auto-detected system-installed AWS-LC" line, and `readelf -d` on the binary
  lists no `libcrypto` or `libssl`

### Requirement: Baseline and v3 builds use the shipped bindings
The baseline and v3 release builds SHALL use whisper-rs-sys's shipped bindings and SHALL NOT run bindgen. A baseline
or v3 build SHALL fail when the bindings it compiled differ from the crate's `src/bindings.rs`, and any release build
SHALL fail when whisper-rs-sys reports "Unable to generate bindings".

#### Scenario: Building the baseline variant
- **WHEN** the release builds the baseline variant
- **THEN** its environment has `WHISPER_DONT_GENERATE_BINDINGS=1`, and the `bindings.rs` in whisper-rs-sys's
  `OUT_DIR` is byte for byte the crate's `src/bindings.rs`
