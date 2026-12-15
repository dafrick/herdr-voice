# Contributing to Earful

This guide is for anyone who changes Earful, person or agent. The rules for the whole repo (how a change is made,
commands, conventions) are in the [root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only Earful
needs.

## Where things are

| Path | What it holds |
|---|---|
| `Cargo.toml`, `Cargo.lock` | The Cargo workspace for the three crates below. |
| `crates/earful-proto/` | Protocol types and schema generation. |
| `crates/earful/` | Engine, sinks, server and CLI; builds the `earful` binary. |
| `crates/earful-client/` | Rust client for the protocol. |
| `clients/ts/` | `@earful/client`, the TypeScript client generated from the schema. |
| `schema/` | The protocol schema, generated and checked in. |

All crates are placeholders for now.

## Published interface

Other modules may use only these paths of Earful, never its source files (ADR 0003). `module-check` reads this
list.

- `schema/`
- `clients/ts/`

## Commands

Earful's recipes live in `justfile` here and are imported by the root `justfile`. Run `just` from the repo
root: in this folder `just` finds only this file. `just earful-build` builds the workspace and `just earful-test`
runs its tests; both also work from this folder, as every module must build and test on its own (ADR 0003).

## Rules

- The protocol has its own semantic version (ADR 0010), separate from Earful's version.
- Transcription runs locally with Whisper. Audio never leaves the machine and is never stored (ADR 0013).
- Text leaves the machine only through a remote cleanup provider the person explicitly turned on (ADR 0013).
- Text reaches herdr terminals only through herdr-core's documented API, never `hc send` or `terminal.send`
  (ADR 0011, ADR 0012).
- Earful knows no UI and must not depend on any UI module (ADR 0006).

## Releases

Earful is released on its own with tags `earful-vX.Y.Z` (ADR 0003). The release workflow arrives with
`add-repo-foundation`.
