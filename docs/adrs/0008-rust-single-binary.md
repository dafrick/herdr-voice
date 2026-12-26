# 0008. Write Earful in Rust as one binary that is both CLI and service

- Status: Superseded by [0025](0025-rust-program-with-engine-workers.md)
- Date: 2026-12-13
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: review

## Summary

In the context of a background service that records audio and runs Whisper on people's own machines, facing the
need for a small, dependable install on Linux, macOS and Windows, we decided to write Earful in Rust as a single
binary that is both the command-line tool and the service, and not Python or Go, nor separate client and server
programs, to achieve one file to install with native audio and whisper.cpp, accepting longer builds and a smaller
pool of contributors than Python.

## Context

The service needs audio capture, a whisper.cpp and llama.cpp binding, a WebSocket server and careful handling of
memory and threads. It is installed by a one-click step in the mod, by Nix and by `cargo binstall`, so it should
be one self-contained file. Python is the usual choice for speech tools but brings a runtime and packages; Go has
weaker bindings for whisper.cpp.

## Options considered

1. **Python** (faster-whisper and similar): rich ecosystem, but a heavy install, slow start and hard packaging.
2. **Go**: easy single binaries, but whisper.cpp bindings and audio libraries are less mature.
3. **Rust**: `whisper-rs`, `llama-cpp-2`, `cpal` exist and are maintained; single binary; strict about
   memory and threads; slower to build.
4. **Separate `earful` and `earfuld` programs**: clearer roles, but two files to install and keep in step.

## Decision

Earful MUST be written in Rust as one binary, `earful`. `earful serve` runs the service; every other subcommand
MUST be a client of it (ADR 0009). Protocol types MUST live in their own crate so other Rust clients can use them.

## Consequences

- One file per platform, checked by SHA-256 at install.
- Native libraries (whisper.cpp, llama.cpp, ALSA) are linked at build time; release builds run in CI on an older
  Linux base to stay compatible (ADR 0017).
- Contributors need Rust; the Nix dev shell provides it.

## Links

- `docs/architecture.md` §6, ADR 0014.
