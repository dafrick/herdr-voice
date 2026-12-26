# Proposal

## Why

Earful runs transcribe.cpp, a large C++ engine with one maintainer and no fuzzing, inside the service process. That
process holds the connection token, the keyring, history and the sinks that type into terminals. A memory bug that
a model file or the GPU driver reaches could read or use all of them, and an `abort()` in ggml stops the service in
the middle of every session. The audit of transcribe-cpp 0.6.0 (`modules/earful/supply-chain/reviews/speech.md`,
remediation 6) asks for the engine to run in a worker process of its own, and ADR 0022 makes that a condition for
loading any GGUF model or any model the person supplies (`switch-to-transcribe-cpp` design 13, issue #99). This
change is due as a proposal by 2027-03-31 and in a release by 2027-06-19.

## What Changes

- **A worker process for the engine.** The speech engine (Whisper and the Silero voice activity model) runs only in
  `earful-transcribe`, a separate executable from its own Cargo package. The service no longer links
  transcribe.cpp or ggml at all; a check keeps it that way.
- **Confinement.** The worker closes every inherited descriptor, sets `PR_SET_NO_NEW_PRIVS`, gets a clean
  environment, cannot reach the network (seccomp, plus Landlock's network rules where the kernel has them), the
  keyring, D-Bus or the runtime folder, and can read only the models folder; on a GPU build it can also read what
  the driver needs and open the GPU's render nodes. It cannot start programs or processes, signal or trace other
  processes, or leave a core dump. A CPU worker can write no file at all, with or without Landlock; a GPU worker
  runs only with Landlock. The service makes itself not dumpable, so the worker cannot reach its memory.
- **Models as file descriptors.** The service checks a model (SHA-256, format) and sends the open file to the
  worker, which loads that very file. The worker never opens a model by name.
- **A small, framed protocol on a socket pair.** Bounded messages, the service validating every reply (and the
  worker's standard error) as untrusted input, cancel at once, a deadline for every job, and a hard kill when a
  job, a cancel or a stop is not answered in time.
- **Crash isolation, supervised by the service.** The service starts, restarts (with backoff) and kills its worker;
  no process manager is involved. A crashed worker costs the dictation it was running (`error_model`), never the
  service; the next dictation gets a new worker. A model that crashes the engine three times in a row is refused
  until its file changes. A crash on the GPU falls back to the CPU and transcribes that dictation again there once,
  saves "Run on" as CPU and tells the person, with how to switch back.
  A broken install (missing or mismatched worker) ends a dictation with `error_internal` and fails `earful version
  --json`, so the mod's install check catches it; no worker problem fails `dictation.start`.
- **Builds, one download.** The CPU and Vulkan builds become builds of the worker only: one service binary per
  architecture, and `libexec/earful-transcribe`, `-v3` and `-vulkan` next to it, all in the one release tarball the
  mod installs as today. The Nix package puts the workers in `libexec/earful/`. The worker's start is the Vulkan
  probe; the service no longer execs itself into another build.
- **Ready for chunks and streams** (a requirement, the owner). The worker's protocol is job-based and incremental
  (begin, push audio, cut, finish), so chunked transcription (`add-chunked-transcription`) and a streaming model can
  use it without a new protocol. Neither is implemented here.
- **Performance.** Worker start, restart and the cost of the process boundary become nightly metrics; the model
  stays loaded in the worker across dictations, as it does today in the worker thread.
- **Tests.** A test-mode worker runs the test script's results behind the real protocol and sandbox, and can crash
  or hang on cue; a sandbox self-test proves each confinement on the running kernel; a journey shows a crash
  costing one dictation.
- **Records.** ADR 0024 supersedes ADR 0007 with the worker added to the process model; ADR 0025 supersedes ADR 0008
  with `earful` the one program people run and engine workers beside it. Both are Accepted, in `docs/adrs/` (design 15).
  ADR 0027 overrides ADR 0005's `forbid(unsafe_code)` for the worker's package alone: it holds one `unsafe` block,
  the `close_range` call that closes inherited descriptors, and a check keeps it to that one (design 2).
- **Later OSes.** The worker, its protocol and the supervisor carry over to macOS and Windows; only the confinement
  is per OS (design 17).

People notice nothing when it works: the same text, the same speed within a few milliseconds, the same GPU. When
the engine crashes, only that dictation fails, with a message, and the next one works.

## Non-goals

- Chunked transcription, streaming models, GGUF models and person-supplied models. This change only makes them
  possible (ADR 0022).
- Confinement on macOS and Windows. The worker runs as a process there too, without a sandbox, until a change for
  that OS adds one.
- Running local cleanup models (llama.cpp) in a worker: `add-transcript-cleanup` decides that, though it can reuse
  this design.
- A protocol change beyond one new note. Clients see the same methods, states and outcomes; a GPU crash adds the
  note `gpu_fallback` (design 9).

## Capabilities

### New Capabilities

- `earful/engine-isolation`: where the speech engine runs, what it may reach, how a crash, a hang and a cancel end,
  and what the service accepts from it.

### Modified Capabilities

These capabilities are still in pending changes, so this change is archived after them (design 16):

- `earful/earful-service` (`add-voice-dictation`): one service process per user, plus its workers.
- `earful/backend-choice` (`add-backend-setting`): the setting picks a worker build; no exec of the service.
- `repo/speech-engine-build` (`switch-to-transcribe-cpp`): the CPU-level proof and `version --json` cover the worker
  builds.
- `herdr-voice/herdr-app-ui` (`add-voice-dictation`): the control and popup show the `gpu_fallback` note.
- `earful/protocol-fuzzing` (already in `openspec/specs/`): the service's reader of worker replies gets a fuzz target.

## Impact

- Earful: a new crate `crates/earful-transcribe` (the worker, which links `transcribe-cpp`), a new crate
  `crates/earful-engine-ipc` (the worker protocol, plain Rust) and `crates/earful-script` (the test script's types,
  shared by the service's test mode and the test-mode worker). In `crates/earful`: `transcribe/` loses the engine
  and gains the worker client, `variant.rs` chooses a worker build instead of a service build, `serve.rs` starts and
  stops the worker, `session/` maps a worker crash to the dictation's outcome. `Cargo.toml` drops `transcribe-cpp`
  from `earful`.
- New dependencies, critical by ADR 0005 and audited by ADR 0020 before they merge: `landlock` and `seccompiler`
  (or an equivalent the audit prefers), in the worker only. The worker also uses `libc` directly, for
  `close_range`; it is already locked and trusted by its publisher, so it is not new.
- Builds: `scripts/release.ts` (one service build, three worker builds, the instruction scan on the workers, the ELF
  checks on every binary), `nix/earful.nix` (both packages, `libexec/earful/`), `.cargo/config.toml`, `deny.toml`
  (no ggml in `earful`), the `just` test recipes (build the worker first); the release smoke test runs the sandbox
  self-test.
- Tests: `modules/earful/tests/perf/` (new metrics), `tests/models/` (through the worker), journeys (the crash
  journey), the fuzz targets (the service's reader of worker replies).
- The mod: its install check reports a release whose worker is missing or mismatched (`mod/lib/install.js`); the
  control and popup show the `gpu_fallback` note.
- Docs: `docs/architecture.md` §1 and §5, Earful's README (what the sandbox does, how to see its state, installing
  from source with the worker) and CONTRIBUTING (building and finding the worker), `modules/earful/CHANGELOG.md`.
- Records: ADR 0024 supersedes ADR 0007; ADR 0025 supersedes ADR 0008; ADR 0027 overrides ADR 0005 for the
  worker's package.
- Checks: `suppress-check` (`scripts/check/suppress.ts`) keeps the worker's library and binary targets to their one
  `unsafe` block and those of every other Earful package `forbid(unsafe_code)`; test and fuzz crates are not
  covered.
- Protocol: one new note code, `gpu_fallback` (a minor version).
