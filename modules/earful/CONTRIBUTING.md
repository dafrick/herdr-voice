# Contributing to Earful

This guide is for anyone who changes Earful, person or agent. The rules for the whole repo are in the
[root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only Earful needs and the code does not say.

## Where things are

| Path | What it holds |
|---|---|
| `crates/earful-proto/` | The protocol: types, the method and event tables, schema generation and the compatibility comparison. |
| `crates/earful/` | Engine, sinks, server and CLI; builds the `earful` binary. `src/session/` is the dictation engine, `src/audio/`, `src/transcribe/` and `src/text/` its stages, `src/sink/` the delivery sinks, `serve.rs` and `server.rs` the service shell, `cli.rs` the CLI. |
| `crates/earful-client/` | Rust client for the protocol (a placeholder for now). |
| `clients/ts/` | `@earful/client`, the TypeScript client: `src/generated/` comes from the schema, `src/client.ts` is written by hand. |
| `schema/` | `earful.openrpc.json`, the protocol schema, generated and checked in. |
| `tests/models/` | Real-model tests and recorded speech fixtures; `fixtures/SOURCES.md` says where each comes from. |

## Published interface

Other modules may use only these paths of Earful, never its source files (ADR 0003). `module-check` reads this
list.

- `schema/`
- `clients/ts/`

The test-mode script format ([Test scripts](#test-scripts)) is part of the interface too: journeys in other modules
write such files. A change to it that old scripts cannot follow needs a new `version`.

## Working on it

- `just earful-build` and `just earful-test` also work from this folder, as every module must build and test on
  its own (ADR 0003). `just earful-test` also runs the tests that need `--features test-mode`.
- `just cli-check` runs clerical on the `earful` binary with [`clerical.toml`](clerical.toml): a new subcommand that
  only reads, or has `--dry-run`, goes in that file.
- Paths come from `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `HOME`. Point them at a scratch folder
  when you run Earful by hand, to keep your real Earful out of it. Tests must do the same (`tests/common/mod.rs`
  does); they never touch the real `$HOME`.
- **Engines** publish state, levels, model progress and results through `events::Hub`; they never write state
  files. One that must cancel on `service stop --now` watches `server::Handle::stopping`. A new method goes in the
  dispatch table, `Connection::dispatch` in `server.rs`.
- **Settings** are read from `Server::config()` at the start of each dictation, so a `config.set` applies to the
  next one. A dictation is active while `State.sessions` lists it, which is what makes `config.set` and removing
  the selected model answer `busy`; so add the session and read the config inside one `Hub::update_state`.
- **Downloads** in tests use `models::download::Fetch::allow_loopback_http` and the fixture server in
  `tests/fixture_http/`; no test needs the internet.
- **Sinks** block (they run other programs with timeouts), so call them from a blocking thread. The herdr-terminal
  sink's tests start their own herdr-cores with private folders; they need `hc` (in the Linux dev shell) and a bash
  with readline, and skip without them except in CI.

## Building whisper.cpp

`whisper-rs-sys` builds whisper.cpp with CMake. A clean debug build takes about 1.5 minutes on 8 cores; the
`vulkan` feature adds about 7 minutes for its shaders, and `lint-check` builds it too, since it runs clippy with
every feature.

- On x86_64, development and CI builds target x86-64-v3 through the `GGML_*` variables in the root
  `.cargo/config.toml`; without them inference is about ten times slower.
- **CMake does not rerun** when such a variable changes: run `cargo clean -p whisper-rs-sys` after editing them.
- **Your environment reaches CMake.** Every `GGML_*`, `WHISPER_*` and `CMAKE_*` variable, and `CFLAGS`,
  `CXXFLAGS`, `CPPFLAGS` and `LDFLAGS` (with their `TARGET_`, `HOST_` and `_<target>` forms), changes the build, and
  the `[env]` defaults in `.cargo/config.toml` apply only where you have not set one. When a build behaves oddly,
  check `env | grep -E 'GGML|WHISPER|CMAKE|FLAGS'`, then `cargo clean -p whisper-rs-sys`. Release builds clear them
  all (`buildProcessEnv` in `scripts/release.ts`).
- `nix build .#earful` builds a Nix package from this source (`nix/earful.nix` says how); `just flake-build` builds
  it and runs `earful version --json`, but not the tests.

## Release builds

A release tarball holds the `earful` entry point and faster builds in `libexec/`; `src/variant.rs` says how `earful
serve` picks one, and `EARFUL_VARIANT` forces one. To try the choice by hand, unpack what `just release-dry-run`
writes to `dist/earful/`, or put scripts in a `libexec/` next to a copy of the binary, as `tests/variant.rs` does.
How a release is made: [Releases](../../CONTRIBUTING.md#releases).

Each release binary may link only glibc, `libasound.so.2` and, for the Vulkan build, `libvulkan.so.1`; the build
fails otherwise. So a new dependency that links another system library (or needs OpenMP or `libstdc++.so`) breaks
the release: link it statically, load it at run time, or raise it in review first (ADR 0017).

**Licence notices.** After changing a dependency, `Cargo.lock`, `rust-toolchain.toml` or a build-tool pin in
`flake.lock`, run `just notices-gen` and commit [`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES); `scripts/notices.ts`
says what it covers. A crate whose licence file cargo-about cannot split (it leaves `<year>` or `<owner>` unfilled)
goes into `byHand` in `scripts/notices.ts` with its real files. `accepted` in [`about.toml`](about.toml) must equal
`deny.toml`'s licence allow list.

## Test scripts

A build with the `test-mode` feature (ADR 0018) records from a WAV file or silence instead of a microphone and
returns scripted results instead of running a model: `earful serve --test-script <file>`. A service the CLI starts
for a client reads the script named by `EARFUL_TEST_SCRIPT` instead, so journeys can run the copy of Earful the
mod installs. Release builds have no test mode (`just release-features-check`).

The format is documented on `Script` in [`crates/earful/src/transcribe/script.rs`](crates/earful/src/transcribe/script.rs),
with an example at the top of the file. Unknown fields are refused, and paths are relative to the script's folder.
`earful_version` is fixed rather than the crate's version, so the journeys' screens do not change when the version
is bumped for a release.

## Real-model tests

`just model-test` runs `tests/models/` with real Whisper models (they are skipped unless `EARFUL_MODEL_TEST=1`). It
downloads the pinned models in `tests/models/models.json` once, checked against their SHA-256; `just test` never
downloads anything. Fixtures are synthetic or public-domain/CC0 recordings, each listed in
`tests/models/fixtures/SOURCES.md` with its source, licence and how it was cut.

## Changing the protocol

The protocol is defined in `crates/earful-proto` and nowhere else (ADR 0010).

1. Change the types in `src/types.rs`, or add a method or event to the tables in `src/rpc.rs`. Doc comments
   become the schema's descriptions, so write them for client authors.
2. Set `PROTOCOL_VERSION` in `src/lib.rs`: major for anything removed, renamed or given a new type or meaning,
   or a new required request field; minor for additions; patch for descriptions only.
3. Run `just schema-gen`. It writes `schema/earful.openrpc.json` and then `clients/ts/src/generated/`; commit
   both with the change.

Clients must decode enum values they do not know, so a new value is a minor change: every enum the service
sends has a `#[serde(other)] Unknown` variant, left out of the schema with `#[schemars(skip)]`. Add one to any new
enum the service sends. Enums only clients send stay strict. A new shape in a reply or event (another
`anyOf`/`oneOf` variant) is still major. Optional fields are left out, never sent as null. `config.set` patches
use their own types, optional at every depth. Each method has its own params and result type.

`compat-check` compares the schema with the one at the last `earful-vX.Y.Z` tag and fails when the version bump is
smaller than the change needs; before the first release it is skipped, and in a shallow clone it fails. The
TypeScript client has no runtime dependencies and needs only a `WebSocket`; it does not reconnect.

## Rules

- The protocol has its own semantic version (ADR 0010), separate from Earful's version.
- Transcription runs locally with Whisper. Audio never leaves the machine and is never stored (ADR 0013).
- Text leaves the machine only through a remote cleanup provider the person explicitly turned on (ADR 0013).
- Text reaches herdr terminals only through herdr-core's documented API, never `hc send` or `terminal.send`
  (ADR 0011, ADR 0012).
- Earful knows no UI and must not depend on any UI module (ADR 0006).

## Releases

Earful is released on its own with tags `earful-vX.Y.Z` (ADR 0003), from the version in `Cargo.toml`
(`[workspace.package]`), which `earful version` prints. How: [Releases](../../CONTRIBUTING.md#releases) in the root
CONTRIBUTING.
