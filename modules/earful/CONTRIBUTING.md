# Contributing to Earful

This guide is for anyone who changes Earful, person or agent. The rules for the whole repo are in the
[root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only Earful needs and the code does not say.

## Where things are

`crates/earful-client/` is a placeholder for now. In `clients/ts/`, `src/generated/` comes from the schema and
`src/client.ts` is written by hand. `tests/models/fixtures/SOURCES.md` says where each speech fixture comes from.

## Published interface

Other modules may use only these paths of Earful, never its source files (ADR 0003). `module-check` reads this
list.

- `schema/`
- `clients/ts/`

The test-mode script format ([Test scripts](#test-scripts)) is part of the interface too: journeys in other modules
write such files.

## Working on it

- `just earful-build` and `just earful-test` also work from this folder, as every module must build and test on
  its own (ADR 0003). `just earful-test` also runs the tests that need `--features test-mode`.
- `just cli-check` runs [clerical](https://github.com/dafrick/clerical) on the `earful` binary with [`clerical.toml`](clerical.toml): a new subcommand that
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
- **Processes a test starts** stop with it even when it is killed, through a watchdog (`tests/common/reaper.rs`):
  mark them with a variable they keep (herdr-core keeps the XDG folders, not ours). `just earful-test` fails when
  a run leaves one behind.

## Building the speech engine

`transcribe-cpp-sys` builds transcribe.cpp and its ggml with CMake (ADR 0022). Only the worker,
`crates/earful-transcribe`, links it; `deps-check` keeps it out of the service. The `vulkan` feature adds its
shaders, and `lint-check` builds it too, since it runs clippy with every feature.

- The service runs the worker it finds beside it (`src/worker/locate.rs`), so build `-p earful-transcribe` with
  `-p earful` before you run `target/debug/earful serve` by hand. The tests use a test-mode worker in
  `target/test-worker/`, which the `just` recipes build first.

- ggml's settings go through one variable, `TRANSCRIBE_CMAKE_ARGS`, never `GGML_*` ones. On x86_64, development
  and CI builds target x86-64-v3 through it in the root `.cargo/config.toml`; without it ggml builds for your own
  CPU (`GGML_NATIVE`).
- CMake reruns when `TRANSCRIBE_CMAKE_ARGS`, `CMAKE_ARGS` or `TRANSCRIBE_DIR` changes, but a switch you remove
  stays in its cache: run `cargo clean -p transcribe-cpp-sys` after removing one.
- **Your environment reaches CMake.** `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS` are passed to it verbatim,
  `TRANSCRIBE_DIR` links a prebuilt library instead of the bundled source, and `CMAKE_*`, `CFLAGS`, `CXXFLAGS`,
  `CPPFLAGS` and `LDFLAGS` (with their `TARGET_`, `HOST_` and `_<target>` forms) change the build; the `[env]`
  defaults in `.cargo/config.toml` apply only where you have not set one. When a build behaves oddly, check
  `env | grep -E 'TRANSCRIBE|CMAKE|FLAGS'`, then `cargo clean -p transcribe-cpp-sys`. Release builds see only
  the variables `buildProcessEnv` in `scripts/release.ts` allows (proxy variables included), and refuse to start
  while a cargo config file exists in `$CARGO_HOME` or above the checkout.
- `nix build .#earful` builds a Nix package from this source (`nix/earful.nix` says how); `just flake-build` builds
  it and runs `earful version --json`, but not the tests.

## Release builds

A release tarball holds `earful` and, in `libexec/`, its worker builds; `src/worker/choice.rs` (`plan`) says how
`earful serve` picks one from the `backend` setting. `EARFUL_VARIANT=cpu|v3|vulkan`, for troubleshooting, forces one
and wins over the setting. To try the choice by hand, unpack what `just release-dry-run` writes to `dist/earful/`, or
put scripts in a `libexec/` next to a copy of the binary, with an `earful-transcribe.sha256` listing them (else
`serve` sees a broken install), as `tests/variant.rs` does.
How a release is made: [Releases](../../CONTRIBUTING.md#releases).

Each release binary may link only glibc, `libasound.so.2` and, for the Vulkan build, `libvulkan.so.1`; the build
fails otherwise. So a new dependency that links another system library (or needs OpenMP or `libstdc++.so`) breaks
the release: link it statically, load it at run time, or raise it in review first (ADR 0023).

**Licence notices.** After changing a dependency, `Cargo.lock`, `rust-toolchain.toml` or a build-tool pin in
`flake.lock`, run `just notices-gen` and commit [`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES); `scripts/notices.ts`
says what it covers. A crate whose licence file cargo-about cannot split (it leaves `<year>` or `<owner>` unfilled)
goes into `byHand` in `scripts/notices.ts` with its real files. `accepted` in [`about.toml`](about.toml) must equal
`deny.toml`'s licence allow list. The mod's zip bundles no third-party code, so it has no notices.

## Test scripts

A `test-mode` build (ADR 0021) records and transcribes as a JSON test script says. The format is documented on
`Script` in [`crates/earful-script/src/lib.rs`](crates/earful-script/src/lib.rs). It is part of the
published interface, so a change that old scripts cannot follow needs a new `version`.

## Real-model tests

`just model-test` runs `tests/models/` with real Whisper models (they are skipped unless `EARFUL_MODEL_TEST=1`). It
downloads the pinned models in `tests/models/models.json` once, checked against their SHA-256; `just test` never
downloads anything. Fixtures are synthetic or public-domain/CC0 recordings, each listed in
`tests/models/fixtures/SOURCES.md` with its source, licence and how it was cut.

`no_speech_matches_the_baseline` runs noise, and speech followed by silence or noise, through the full pipeline
and checks its decisions against `tests/models/no-speech-baseline.json`: noise that delivered nothing still does,
and speech stays within a word error rate limit with its segments kept. A change that improves a case records the
baseline again with `EARFUL_NO_SPEECH_BASELINE=record just model-test` and says so in its pull request.

## Changing the protocol

The protocol is defined in `crates/earful-proto` and nowhere else (ADR 0010).

1. Change the types in `src/types.rs`, or add a method or event to the tables in `src/rpc.rs`. Doc comments
   become the schema's descriptions, so write them for client authors.
2. Set `PROTOCOL_VERSION` in `src/lib.rs`: major for anything removed, renamed or given a new type or meaning,
   or a new required request field; minor for additions; patch for descriptions only.
3. Run `just schema-gen`. It writes `schema/earful.openrpc.json` and then `clients/ts/src/generated/`; commit
   both with the change.
4. Clients ask in `hello` for the version they *need*, set by hand, not the one they were built from:
   `NEEDED_PROTOCOL` in `crates/earful/src/client.rs` (the CLI), `clients/ts/src/client.ts` and the mod's
   `mod/lib/earful.js`. So a newer CLI or mod still reaches an older Earful that is running. When a client starts
   using something a later minor added, raise its needed version in the same change; `protocol-needs-check` fails
   when it has not.

Clients must decode enum values they do not know, so a new value is a minor change: every enum the service
sends has a `#[serde(other)] Unknown` variant, left out of the schema with `#[schemars(skip)]`. Add one to any new
enum the service sends. Enums only clients send stay strict. A new shape in a reply or event (another
`anyOf`/`oneOf` variant) is still major. Optional fields are left out, never sent as null. `config.set` patches
use their own types, optional at every depth. Each method has its own params and result type.

`compat-check` compares the schema with the one at the newest `earful-v*` tag, pre-releases included (mods pin
release candidates too), and fails when the version bump is smaller than the change needs; before the first release
it is skipped, and in a shallow clone it fails. The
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
