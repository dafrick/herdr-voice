# Spec Delta

## Purpose

What a release build of Earful may take from the machine it runs on, and which sources and bindings it builds from.

## ADDED Requirements

### Requirement: Release builds see only an allowlisted environment
A release build SHALL run with only the variables on an allowlist, plus the ones the build sets itself. Any other
variable, such as `RUSTC_WRAPPER`, `RUSTFLAGS`, `CC`, `CFLAGS`, `CMAKE_*`, `GGML_*`, `WHISPER_*`, `AWS_LC_SYS_*` or
`OPENSSL_*`, SHALL NOT reach it. The build SHALL set `GGML_CCACHE=OFF` and SHALL keep git from looking above its
build folder.

#### Scenario: A stray variable in the shell
- **GIVEN** a shell with `RUSTC_WRAPPER`, `OPENSSL_DIR` and `AWS_LC_SYS_STATIC` set
- **WHEN** the release builds a variant
- **THEN** none of them is in the build's environment, and `PATH` and `HOME` are

### Requirement: The bundled AWS-LC is always used
Every build of Earful (release, development, CI and the Nix package) SHALL build AWS-LC from the source bundled
in aws-lc-sys and SHALL NOT link a system AWS-LC or OpenSSL. A release build that reports a system AWS-LC SHALL fail.

#### Scenario: A system AWS-LC is installed
- **GIVEN** a machine with AWS-LC on the pkg-config path
- **WHEN** Earful is built
- **THEN** the binary contains the bundled AWS-LC, statically linked

### Requirement: Baseline and v3 builds use the shipped bindings
The baseline and v3 release builds SHALL use whisper-rs-sys's shipped bindings and SHALL NOT run bindgen. A build
whose output says it generated bindings, or fell back to them after a failure, SHALL fail.

#### Scenario: Building the baseline variant
- **WHEN** the release builds the baseline variant
- **THEN** its environment has `WHISPER_DONT_GENERATE_BINDINGS=1` and the build does not run bindgen
