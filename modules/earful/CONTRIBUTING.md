# Contributing to Earful

This guide is for anyone who changes Earful, person or agent. The rules for the whole repo (how a change is made,
commands, conventions) are in the [root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only Earful
needs.

## Where things are

| Path | What it holds |
|---|---|
| `Cargo.toml`, `Cargo.lock` | The Cargo workspace for the three crates below. |
| `crates/earful-proto/` | Protocol types, the method and event tables, schema generation (`earful-schema`) and the compatibility comparison. |
| `crates/earful/` | Engine, sinks, server and CLI; builds the `earful` binary. The session engine: `src/session/` (state machine, `last.json`, test mode's parts). The engine's stages: `src/audio/` (capture), `src/transcribe/` (Whisper, the energy gate and Silero VAD, test-mode scripts), `src/text/` (replacement rules). The service shell: `serve.rs` (lock, connection file, run), `server.rs` (handshake, `hello`, dispatch table, stop and idle exit), `events.rs` (the hub engines publish to), `runtime.rs` and `paths.rs` (runtime folder, XDG paths), `jsonrpc.rs`; settings: `config.rs` (validation, atomic writes, the `config::Store` engines read); models: `models/` (`catalogue.rs`, the compiled-in list; `download.rs`, HTTPS download with resume; `mod.rs`, install, remove, `State.needs`); the CLI: `cli.rs`, `cli/settings.rs` (`config`, `models`), `client.rs`, `output.rs`. `variant.rs` picks the release build that runs ([Release builds](#release-builds)). |
| `crates/earful/tests/variant.rs` | That choice, with fake builds next to a copy of the binary. |
| `crates/earful/tests/config_models.rs` | Config and models: the server in process with models from `tests/fixture_http/`, a local HTTP server (no test needs the internet), and the `config` and `models` commands. |
| `crates/earful/tests/service.rs` | The service shell end to end, running the binary with private XDG folders. |
| `crates/earful/tests/sessions.rs` | Dictation sessions end to end over the WebSocket, against `earful serve --test-script` (needs `--features test-mode`; `just earful-test` runs it). |
| `crates/earful/src/sink/` | Delivery sinks (ADR 0011, ADR 0012): the `Sink` trait, `return`, `clipboard.rs` (arboard, then the command-line tools), `text.rs` (sanitising, size limit, joined lines), and `herdr/` behind the `sink-herdr` feature (`wire.rs` framing, `conn.rs` the `hc connect` transport, `paste.rs` bracketed-paste detection). |
| `crates/earful/tests/herdr_sink.rs` | The herdr-terminal sink against isolated real herdr-cores, including a joined machine. |
| `clerical.toml` | The config `just cli-check` checks the `earful` CLI with. |
| `crates/earful-client/` | Rust client for the protocol. |
| `clients/ts/` | `@earful/client`, the TypeScript client: `src/generated/` comes from the schema, `src/client.ts` is written by hand. |
| `schema/` | `earful.openrpc.json`, the protocol schema, generated and checked in. |
| `tests/models/` | Real-model tests and recorded speech fixtures (`add-voice-dictation` design 16); `fixtures/SOURCES.md` says where each fixture comes from. |

`earful-client` is a placeholder for now.

## Published interface

Other modules may use only these paths of Earful, never its source files (ADR 0003). `module-check` reads this
list.

- `schema/`
- `clients/ts/`

The test-mode script format ([Test scripts](#test-scripts)) is part of the interface too: journeys in other modules
write such files. A change to it that old scripts cannot follow needs a new `version`.

## Commands

Earful's recipes live in `justfile` here and are imported by the root `justfile`. Run `just` from the repo
root: in this folder `just` finds only this file. `just earful-build` builds the workspace and `just earful-test`
runs its tests; both also work from this folder, as every module must build and test on its own (ADR 0003).
`just earful-test-mode-build` builds `earful` with the `test-mode` feature and copies it to `target/journey/`,
where the user journeys' fixture finds it (`scripts/journeys/lib/earful.ts`).
`just cli-check` (root) runs clerical against the `earful` binary with [`clerical.toml`](clerical.toml); a new
subcommand that only reads, or has `--dry-run`, goes in that file.

**Running it by hand.** Every path comes from `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME` and `HOME`, so point them at a
scratch folder to keep your real Earful out of it, for example
`XDG_RUNTIME_DIR=$PWD/.dev/run XDG_CONFIG_HOME=$PWD/.dev/config earful service connect`. Tests must do the same
(`tests/common/mod.rs` does); they never touch the real `$HOME`.

**Device tests.** `devices.monitor` (`Engine::test_devices`, `audio/monitor.rs`) opens the devices on a thread of
its own, one after another, and sends each one's levels, ten times a second, to the connection that asked
(`event.devices`, with the test's `test_id`). Samples go only into a level meter and are dropped at once (ADR
0013). A name the source does not list is reported as not found and never opened. One test runs at a time, and
calls are serialized, so a device is never opened by two tests; a new call, from any client, replaces the test. It
ends on `devices.unmonitor`, when its connection closes (`DeviceTestGuard`), when a dictation starts (it needs the
microphone; a start ends the test before it opens one, and a failure while closing never fails the start) or
after 60 s, when it also leaves the engine's slot; its last event has `ended` and all levels 0.

**Adding a method.** The dispatch table is `Connection::dispatch` in `server.rs`: match the method's `NAME` and
decode its params with `call::<M>`. Methods not matched there answer "not implemented in this Earful build yet".
Engines publish state, levels, model progress and results through `events::Hub`; they never write state files.
Engines that must cancel on `service stop --now` watch `server::Handle::stopping`.

**Settings and models for engines.** Read the config from `Server::config()` (a `config::Store`) at the start of
each dictation, so a `config.set` applies to the next one. The transcriber loads `Models::selected_path()`
(`Server::models()`); `None` means the start fails with `error_model`. A dictation is active while `State.sessions`
lists it: that is what makes `config.set` and removing the selected model answer `busy`, so the session engine
needs no other hook; `config.set` and the model commit check it with `Hub::while_idle`, so the session engine
should add a session and read the config inside one `Hub::update_state`. The voice activity model is at
`Models::vad_path()`.

Tests that download use `models::download::Fetch::allow_loopback_http` and the fixture server. The field exists
only with the `test-mode` feature, so `tests/config_models.rs` needs it (`required-features`; `just earful-test`
runs it). Otherwise only `https://` URLs to Hugging Face's hosts are fetched.

**Sinks.** `sink::Sinks::new` builds this build's sinks around one shared clipboard; `available()` is what
`hello` reports. Sinks block (they run other programs with timeouts), so call them from a blocking thread. The
`sink-herdr` feature (on by default, so release builds have it) adds the herdr-terminal sink;
`cargo build --no-default-features` builds Earful without it. Its integration tests start their own herdr-cores
with private `HC_SESSION`, `HOME` and XDG folders and a cleared environment, never your real one; they need `hc`
(in the Linux dev shell) and a bash with readline, and skip without them except in CI.

## Building whisper.cpp

`whisper-rs-sys` builds whisper.cpp with CMake, clang (bindgen) and a C++ compiler; the dev shell has them. A clean
debug build of `earful` with every dependency takes about 1.5 minutes on 8 cores (whisper.cpp alone about one); the
`vulkan` feature also generates and compiles its shaders, about 7 minutes. `lint-check` runs clippy with every feature, so it builds the Vulkan backend too.

- The default build is CPU only. `--features vulkan` adds whisper.cpp's Vulkan backend (design 5) and links
  `libvulkan.so.1`.
- On x86_64, development and CI builds of ggml target x86-64-v3 (AVX2, FMA, F16C) through the `GGML_*` variables
  in the root `.cargo/config.toml`; whisper-rs-sys passes them to CMake. Without them inference is about ten times
  slower. Releases also ship a baseline build, chosen at start on CPUs without AVX2 (design 18, task 8.5).
  CMake does not rerun when they change: `cargo clean -p whisper-rs-sys` after editing them.
- **Your environment reaches CMake.** whisper-rs-sys passes every `GGML_*`, `WHISPER_*` and `CMAKE_*` variable in
  your environment to CMake, and the cmake crate also reads `CMAKE` and `TARGET_CMAKE_*`/`HOST_CMAKE_*`; the cc and
  cmake crates add `CFLAGS`, `CXXFLAGS`, `CPPFLAGS` and `LDFLAGS` (and their `TARGET_`, `HOST_` and `_<target>`
  forms) to every C and C++ compile. In
  development and CI builds nothing removes them: one left exported in your shell (say `GGML_CUDA` or
  `CMAKE_BUILD_TYPE` from another project) silently changes your whisper.cpp, and the `[env]` defaults in
  `.cargo/config.toml` apply only where you have not set the variable. Check with `env | grep -E 'GGML|WHISPER|CMAKE|FLAGS'`
  when a build behaves oddly, then `cargo clean -p whisper-rs-sys`. Release builds (`just earful-release-build`)
  remove all of them and set only their own (`buildProcessEnv` in `scripts/release.ts`).
- **Nix package.** `nix build .#earful` builds `earful` from this source (`nix/earful.nix`: `buildRustPackage`
  with the toolchain from `rust-toolchain.toml` and the crates from `Cargo.lock`, offline in the sandbox, with
  vendored AWS-LC as in the releases). It is the CPU build for the architecture's baseline, so it runs on any CPU
  of that architecture; `ggmlV3 = true` (x86-64-v3) and `vulkan = true` are overrides (`earful.override { ... }`).
  It links Nix's glibc and libraries and picks no variant at start. Paths into the toolchain are remapped
  (`--remap-path-prefix`), and `disallowedReferences` fails the build if the toolchain or the compiler ends up in
  its runtime closure (about 70 MiB: glibc, the C++ runtime, alsa-lib). It installs `LICENSE` and
  `THIRD-PARTY-NOTICES` in `share/doc/earful/`, and `meta.license` lists the licences of what is compiled in.
  `nix flake check` (`just flake-build`) builds it and runs its `version --json`; it does not run the tests,
  which `just check` runs.

## Release builds

A release tarball holds `earful`, built for the baseline CPU without Vulkan, and next to it
`libexec/earful-v3` (x86_64 only: ggml for x86-64-v3) and `libexec/earful-vulkan` (whisper.cpp's Vulkan backend,
baseline CPU code). `earful` is the entry point. When `earful serve` starts and finds `libexec/` next to itself,
it picks a build before any model loads (`src/variant.rs`, design 5 and 18):

1. `earful-vulkan`, if it exits 0 when started with `EARFUL_PROBE_VULKAN=1`: it does so when whisper.cpp lists a
   Vulkan GPU. Software rasterisers (lavapipe, which Vulkan lists as `llvmpipe`, and SwiftShader) do not count: they run on the
   CPU. Without a Vulkan loader the child does not start; a hanging driver is killed after 5 s.
2. `earful-v3`, on a CPU with AVX, AVX2, FMA, F16C and BMI2.
3. Otherwise `earful` itself.

It execs the chosen build with the same arguments and logs which one and why on stderr (`earful: info: running
the v3 build: ...`). `EARFUL_VARIANT=cpu`, `v3` or `vulkan` forces a build, for troubleshooting.
`earful version --json` reports `cpu_features`, the CPU features ggml was built with, so you can see which build
answers. Other commands, development builds (no `libexec/`) and the
variants themselves never hand over. To try the choice by hand, build the release for your machine with `just
release-dry-run` and unpack `dist/earful/*.tar.gz`, or put scripts in a `libexec/` next to a copy of the binary,
as `tests/variant.rs` does.

Release builds run in the dev shell, linked with zig for glibc 2.35 (`just earful-release-build <variant>`, from
the repo root); [Releases](../../CONTRIBUTING.md#releases) in the root CONTRIBUTING says how a release is made.
Each binary may need only glibc, `libasound.so.2` and, for the Vulkan build, `libvulkan.so.1`; the build fails
otherwise. So a new dependency that links another system library (or needs OpenMP or `libstdc++.so`) breaks the
release: link it statically, load it at run time, or raise it in review first (ADR 0017).

**Licence notices.** Each tarball carries [`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES), which `just notices-gen`
writes (`scripts/notices.ts`) and `notices-check` (in `just check`) keeps current: after changing a dependency,
`Cargo.lock`, `rust-toolchain.toml` or the zig, Vulkan headers or other pins in `flake.lock`, run `just notices-gen`
and commit the file. Crates are named without their versions, so a version bump alone (a Dependabot pull request)
changes nothing; a changed licence text does. It holds:

- the Rust crates of the release builds (default features and `vulkan`, Linux x86_64 and aarch64, without build
  and dev dependencies), from each crate's own licence files, by cargo-about ([`about.toml`](about.toml)) offline;
  a crate whose licence it cannot read, or one not on the list, fails, and `accepted` there must equal
  `deny.toml`'s allow list;
- AWS-LC (aws-lc-sys and aws-lc-rs, rustls's cryptography), written out verbatim: its `LICENSE` (Amazon,
  BoringSSL's Google, the OpenSSL Project, Eric Young's SSLeay, s2n-bignum and the others it names), fiat-crypto's
  licence and the jitterentropy notice (BSD-3-Clause, Stephan Mueller). cargo-about cannot split such a combined
  licence file and falls back to empty templates, so a template left unfilled (`<year>`, `<owner>`, the ISC
  licence naming the Internet Systems Consortium) fails `notices-check`; such a crate goes into `byHand` in
  `scripts/notices.ts` with its real files;
- whisper.cpp and ggml (MIT), vendored by whisper-rs-sys, whose own Unlicense covers only the binding, and the
  YaRN code in ggml's CPU backend (MIT, its own copyright);
- the Vulkan headers (Apache-2.0 OR MIT), whose C++ wrapper the Vulkan build compiles in;
- LLVM's libc++, libc++abi and libunwind, which zig links statically: their Apache-2.0 with LLVM Exceptions
  needs no notice in compiled form, but their older code is also under the NCSA and MIT licences, which do, so
  their licence files are included;
- zig's compiler-rt (MIT);
- the Rust standard library (MIT OR Apache-2.0): its in-tree notices from the toolchain's
  `COPYRIGHT-library.html` (with the Unicode tables' licence), and the `LICENSE-MIT` files of the crates.io crates
  it links on Linux (addr2line, adler2, cfg-if, gimli, hashbrown, libc, memchr, miniz_oxide, object,
  rustc-demangle) at the versions of its own `Cargo.lock` from rust-src, which cargo fetches for `notices-gen`.

Not listed, because none of it is in the binaries: glibc, linked dynamically from the system (the startup files
zig links statically are LGPL-2.1 with the FSF's exception for linking them into any program, apart from
`csu/init.c`, which holds only the `_IO_stdin_used` constant); ggml's code that the build leaves out (llamafile,
KleidiAI, the other GPU backends); the build tools; and the models, which Earful downloads (the Whisper models and
the Silero VAD model, both MIT). The mod's zip bundles no third-party code, so it has no notices.

## Test scripts

A build with the `test-mode` feature (ADR 0018) records from a WAV file or silence instead of the microphone and
returns scripted transcription results instead of running a model: `earful serve --test-script <file>`. Builds
without the feature have no such flag, so a release build given one exits with a usage error (2);
`just release-features-check` fails when a release feature set turns test mode on. A script that cannot be read
stops `serve` with exit 1 before it takes the lock. A test script is a JSON file:

```json
{
  "version": 1,
  "audio": { "source": "wav", "path": "hello.wav", "at_end": "silence" },
  "transcripts": [
    { "result": "text", "text": "hello world", "delay_ms": 500 },
    { "result": "no_speech" },
    { "result": "error", "detail": "model crashed", "delay_ms": 100 }
  ],
  "clipboard": { "to": "file", "path": "clipboard.txt" }
}
```

- `version`: 1, the script format. Unknown fields are refused.
- `earful_version` (optional, default `"0.1.0"`): the version the test-mode build reports, in `earful version` (which
  reads the script `EARFUL_TEST_SCRIPT` names; without one it reports the default) and in `hello`'s
  `service_version`. It is fixed, not the crate's version, so the journeys' screens and storyboards do not change
  when the version is bumped for a release. Release builds report the crate's version; they have no test mode
  (`just release-features-check`).
- `audio`: `{"source": "silence"}` (the default) or `{"source": "wav", "path", "at_end", "device"?}` (`device`
  names the microphone, as `devices.list` and `Session.device` show it; default `file:<path>`). Audio arrives in real
  time, as from a microphone. `path` is relative to the script's folder; any channel count, rate and integer or
  float format works. `at_end` says what happens after the file: `silence` (default), `stop` (no more audio,
  which capture reports as a lost microphone after 1 s) or `lost` (the microphone is unplugged at once). Both give
  note `mic_lost`. `{"source": "none"}` is a machine without an input device (outcome `error_no_mic`), and
  `{"source": "unavailable", "device": "USB Mic"}` a device that fails to open (`error_mic`, detail `USB Mic`).
- `devices` (optional): several input devices in place of `audio`, which must then be left out:
  `[{"name", "default"?, "level"?}]`. Each delivers a steady tone at `level` (0, the default, is silence; 1 is
  full scale) on the scale of `event.level`; the first marked `default` is the default (else the first). A
  dictation records from the configured `device`, or the default with note `device_fallback` when that one is not
  listed; `devices.monitor` hears each at its level. An empty list is a machine without an input device.
- `open_delay_ms` (optional, default 0): how long opening the microphone takes, so a dictation stays `starting`
  that long (a slow device, a cold sound server).
- Gates, so a test decides when a state ends instead of racing a delay: `open_until` (top level) makes opening the
  microphone also wait until that file exists, and `until` on a `text` result makes its transcription wait for its
  file. Paths are relative to the script's folder; a gate holds at most 120 s, and a cancel ends a held
  transcription.
- `transcripts`: what each dictation's transcription returns, in order; after the last one the last repeats, and
  an empty list returns no speech every time. `text` is the recognised text before the replacement rules (outcome
  as for real speech), `no_speech` gives outcome `no_speech`, `error` gives `error_model` with `detail`.
  `delay_ms` (default 0) is how long transcription takes; cancelling the dictation ends it early.

- `clipboard`: where the service's clipboard (the `clipboard` sink, `result.copy` and fallbacks) writes:
  `{"to": "system"}` (the default, as without a script), `{"to": "file", "path"}` (each copy replaces the file,
  0600; `path` is relative to the script's folder) or `{"to": "unavailable"}` (every copy fails, as on a desktop
  without clipboard access).

- `models` (optional): a model catalogue in place of the built-in one, `[{"id", "url", "sha256", "size_bytes",
  "english_only"?, "vad"?}]`, each file named `ggml-<id>.bin` in the models folder. URLs may be
  `http://127.0.0.1:<port>/...` (a local fixture server); at most one entry is `"vad": true`, the voice activity
  model that installs with every Whisper model. With it, `models.list`, `models.install`, `State.needs` and the
  start check use this catalogue and the models folder as a release does, so setup can be tested; without it, any
  selected model counts as installed.

The energy gate and model are skipped: scripted results do not depend on the audio, and without `models` any model
counts as installed.

A service started by the CLI for a client (`earful service connect`, any command that starts one) has no
`--test-script`; in a test-mode build it reads the script named by `EARFUL_TEST_SCRIPT` instead, so journeys can
run the copy of Earful the mod installs.

## Real-model tests

`tests/models/` runs the real Whisper backend with real models (design 16). The tests are skipped unless
`EARFUL_MODEL_TEST=1`; then they use `EARFUL_TINY_MODEL` and `EARFUL_VAD_MODEL` or download the `tiny` model and
the Silero VAD model (the catalogue's companion; `tests/models/models.json` lists both, pinned, and a unit test
keeps it equal to the catalogue) once, checked against their SHA-256, into
`$XDG_CACHE_HOME/earful-test-models`. `just test` never downloads anything. Fixtures are synthetic or
public-domain/CC0 recordings; `tests/models/fixtures/SOURCES.md` records each one's source, licence and how it was
cut.

```sh
EARFUL_MODEL_TEST=1 cargo test --locked --manifest-path modules/earful/Cargo.toml -p earful --test model-tiny
```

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

`schema-check` and `client-check` fail when the checked-in files differ from what the code generates.
`compat-check` compares the schema with the one at the last `earful-vX.Y.Z` tag and fails when the version bump
is smaller than the change needs; before the first release it is skipped, and in a shallow clone it fails. `just earful-test` runs the Rust tests
and the TypeScript client's tests (a round trip against a fake service).

The TypeScript client's tools come from the repo's `pnpm-lock.yaml` (one pnpm workspace with the root;
`just earful-client-install`). The client has no runtime dependencies and needs only a `WebSocket`. It does not
reconnect: after `closed`, fetch the port and token again (`earful service connect --json`).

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
