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
- **Confinement.** The worker sets `PR_SET_NO_NEW_PRIVS`, gets a clean environment, cannot reach the network
  (seccomp, plus Landlock's network rules where the kernel has them), the keyring, D-Bus or the runtime folder, and
  can read only the models folder; on a GPU build it can also open the GPU's render nodes. It cannot start
  programs or trace other processes, and leaves no core dump.
- **Models as file descriptors.** The service checks a model (SHA-256, format) and sends the open file to the
  worker, which loads that very file. The worker never opens a model by name.
- **A small, framed protocol on a socket pair.** Bounded messages, the service validating every reply as untrusted
  input, cancel at once, and a hard kill when a cancel or a stop is not answered in time.
- **Crash isolation.** A crashed worker costs the dictation it was running (`error_model`), never the service; the
  next dictation gets a new worker. Repeated crashes back off, and a model that crashes the engine three times in a
  row is refused until its file changes. A crash on the GPU falls back to the CPU.
- **Builds.** The CPU and Vulkan builds become builds of the worker only: one service binary per architecture, and
  `libexec/earful-transcribe`, `-v3` and `-vulkan` next to it. The worker's start is the Vulkan probe; the service no
  longer execs itself into another build.
- **Ready for chunks and streams.** The worker's protocol is job-based and incremental (begin, push audio, cut,
  finish), so chunked transcription (`add-chunked-transcription`) and a streaming model can use it without a new
  protocol. Neither is implemented here.
- **Performance.** Worker start, restart and the cost of the process boundary become nightly metrics; the model
  stays loaded in the worker across dictations, as it does today in the worker thread.
- **Tests.** A test-mode worker runs the test script's results behind the real protocol and sandbox, and can crash
  or hang on cue; a sandbox self-test proves each confinement on the running kernel; a journey shows a crash
  costing one dictation.
- **Record.** ADR 0024 (Proposed, in this change's `adr-0024.md` until the owner decides; see design 15) supersedes
  ADR 0007 with the worker added to the process model.

People notice nothing when it works: the same text, the same speed within a few milliseconds, the same GPU. When
the engine crashes, only that dictation fails, with a message, and the next one works.

## Non-goals

- Chunked transcription, streaming models, GGUF models and person-supplied models. This change only makes them
  possible (ADR 0022).
- Confinement on macOS and Windows. The worker runs as a process there too, without a sandbox, until a change for
  that OS adds one.
- Running local cleanup models (llama.cpp) in a worker: `add-transcript-cleanup` decides that, though it can reuse
  this design.
- A protocol change. Clients see the same methods, states and outcomes.

## Capabilities

### New Capabilities

- `earful/engine-isolation`: where the speech engine runs, what it may reach, how a crash, a hang and a cancel end,
  and what the service accepts from it.

### Modified Capabilities

None in `openspec/specs/`. The speech engine requirements of `switch-to-transcribe-cpp` (not yet archived) still
hold; this change adds to them.

## Impact

- Earful: a new crate `crates/earful-transcribe` (the worker, which links `transcribe-cpp`) and a new crate
  `crates/earful-engine-ipc` (the worker protocol, plain Rust). In `crates/earful`: `transcribe/` loses the engine
  and gains the worker client, `variant.rs` chooses a worker build instead of a service build, `serve.rs` starts and
  stops the worker, `session/` maps a worker crash to the dictation's outcome. `Cargo.toml` drops `transcribe-cpp`
  from `earful`.
- New dependencies, critical by ADR 0005 and audited by ADR 0020 before they merge: `landlock` and `seccompiler`
  (or an equivalent the audit prefers), in the worker only.
- Builds: `scripts/release.ts` (one service build, three worker builds, the instruction scan on the worker),
  `nix/earful.nix`, `.cargo/config.toml`, `deny.toml` (no ggml in `earful`), the release smoke test runs the
  sandbox self-test.
- Tests: `modules/earful/tests/perf/` (new metrics), `tests/models/` (through the worker), journeys (the crash
  journey), the fuzz targets (the service's reader of worker replies).
- Docs: `docs/architecture.md` §1 and §5, Earful's README (what the sandbox does and how to see its state) and
  CONTRIBUTING (building and finding the worker), `modules/earful/CHANGELOG.md`.
- Records: ADR 0024 supersedes ADR 0007.
- Protocol: none.
