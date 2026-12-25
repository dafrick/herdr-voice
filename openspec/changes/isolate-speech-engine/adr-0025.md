# 0025. Write Earful in Rust as one program that is both CLI and service, with engine workers beside it

- Status: Proposed
- Date: 2026-12-25
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: isolate-speech-engine
- Supersedes: [0008](0008-rust-single-binary.md)
- Overrides: none
- Enforced by: `deps-check`, `test`, review

## Summary

In the context of a dictation service installed on people's machines whose native speech engine must run in a
worker process of its own (ADR 0024), facing a rule that Earful is one binary that links that engine, we decided to
keep `earful` as the one Rust program people install and run, CLI and service, with engine workers as separate
executables shipped and versioned with it, and not one binary that links every engine nor separate client and
server programs, to achieve one install with the engine out of the service, accepting more than one file in a
release.

## Context

ADR 0008 chose Rust and a single binary, `earful`, that is both the command-line tool and the service, with the
native speech and cleanup engines linked into it. That gave one file to install and check.

ADR 0024 moves the speech engine into a worker process, and ADR 0022's rule on ggml copies means the engine can
only be kept out of the service's address space if it is built in a Cargo package of its own, as its own
executable. Releases already hold more than one file: CPU and GPU builds side by side in `libexec/`.

## Options considered

1. **One binary that also runs as the worker** (a hidden subcommand): one file, but the service still links the
   engine, so the isolation of ADR 0024 does not keep the engine's code out of the service.
2. **`earful` plus engine worker executables**: the engine out of the service; a release folder instead of one
   file, installed and checked as one unit.
3. **Separate `earful` and `earfuld` programs**: clearer roles for client and service, but two programs for people
   to install and keep in step, and no gain for isolation.

## Decision

- Earful MUST be written in Rust. `earful` MUST be the one program people run: `earful serve` runs the service, and
  every other subcommand MUST be a client of it (ADR 0009). Protocol types MUST live in their own crate so other
  Rust clients can use them.
- Native engines that ADR 0024 puts in workers MUST be built as separate executables in Cargo packages of their
  own, which `earful` starts; people MUST NOT need to run them by hand.
- A release MUST ship `earful` and its workers together, as one unit installed and checked together (ADR 0016),
  and `earful` MUST refuse a worker of another version.

## Consequences

- Still one program to learn and one release per platform, checked by SHA-256 at install; the release holds the
  worker executables beside `earful`.
- Native libraries are linked into the workers, not into `earful`; release builds still run on an older Linux base
  to stay compatible (ADR 0023).
- Installing from source needs the worker built too; a lone `earful` reports the missing worker.
- Contributors need Rust; the Nix dev shell provides it.

## Links

- ADR 0008 (superseded), ADR 0009, ADR 0016, ADR 0022, ADR 0023, ADR 0024.
- `openspec/changes/isolate-speech-engine/` (design 1, 9, 15).
