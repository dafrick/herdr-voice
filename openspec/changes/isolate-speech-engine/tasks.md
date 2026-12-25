# Tasks

Every code task starts with a failing test. Commits with `TZ=UTC`. Timing goes to the nightly metrics, never into
push-blocking tests (`nightly-performance`).

## 0. Decisions (owner)

- [ ] 0.1 The owner decides ADR 0024 and the open questions of the design (Open Questions 1–5); the answers go into
  the design. `adr-0024.md` moves to `docs/adrs/0024-service-with-sandboxed-engine-worker.md` as Accepted (or
  Rejected), and ADR 0007's status becomes `Superseded by [0024](0024-service-with-sandboxed-engine-worker.md)`,
  in this change's pull request before it merges (design 15)

## 1. Before the code

- [ ] 1.1 Audits (ADR 0020, tier 3; supply-chain pull request with the owner's approval) of `landlock` and
  `seccompiler`, or of the alternatives the audit prefers; no crate merges on a pending audit (design 2)
- [ ] 1.2 Spike on agentbox and the two-GPU machine, findings written into the design: whether a passed file under
  `/proc/self/fd` loads without the models folder rule; which files and devices Mesa (Intel, NVK, AMD if one is at
  hand) and NVIDIA's driver open after confinement; the Vulkan worker's start with and without the shader cache
  (design 4, 8)

## 2. The protocol crate

- [ ] 2.1 `crates/earful-engine-ipc`: frames, kinds, limits and the messages of design 5 and 6, `forbid(unsafe_code)`.
  Tests first: every limit at and past its bound, unknown kinds, broken UTF-8, out-of-order replies, times outside
  the audio, too much text for the audio
- [ ] 2.2 A fuzz target for the service's reader of worker replies, with a seed corpus, next to `hello` and
  `request`

## 3. The worker

- [ ] 3.1 `crates/earful-transcribe`: the channel on stdin, `ready`, `load` with a passed file, `begin`, audio,
  `cut`, `finish`, `cancel` on a reader thread, `shutdown`; the engine code moved from `transcribe/whisper.rs` and
  `vad.rs`, policy (energy gate, per-segment rule, GPU choice, prompt) left in the service (design 1, 5–7, 11).
  Tests first: a whole job gives the same segments as today's worker thread on the speech fixtures; a cancel
  between encoder steps; `mode` it does not know refused
- [ ] 3.2 Confinement in the order of design 2: death signal and parent check, no-new-privileges, no core dump, GPU
  listing, Landlock by ABI, the seccomp deny list for x86_64 and aarch64, the clean environment of design 3. Tests
  first: the sandbox self-test of design 12, at the kernel's ABI and capped at 0, 1 and 3
- [ ] 3.3 The test-mode worker: the script's results behind the real channel and sandbox; crash, hang, exit,
  malformed and oversized replies, and a slow start on cue (design 12)

## 4. The service

- [ ] 4.1 The worker client behind `Transcriber`: start, `ready` and version check, preload, jobs, results checked as
  untrusted, the open model file sent and checked unchanged after the load (design 5, 7). Tests first with the
  test-mode worker: model loaded once across dictations; a version mismatch refused; an oversized reply stops the
  worker
- [ ] 4.2 Crashes, hangs, backoff and the three-crash refusal; GPU crash to CPU with one retry; cancel at once and
  the kill after the grace; `shutdown` at idle exit and stop (design 10, 11). Tests first, on the fake clock, with
  the test-mode worker: each scenario of the spec's crash, backoff and cancel requirements
- [ ] 4.3 Choosing a worker build instead of execing the service (design 9): `variant::choose` over worker builds,
  the Vulkan worker's `ready` as the probe, `backend` and `EARFUL_VARIANT` as today, the worker found only in
  `libexec/` or, in development, next to the service. Tests first: the choice over a fake host, as today's tests;
  `hello`'s `backend` after a GPU crash
- [ ] 4.4 `earful` drops `transcribe-cpp`; `deny.toml` or `deps-check` fails when `earful` depends on a crate that
  bundles ggml (design 1). Test first: a fixture graph with it fails
- [ ] 4.5 `sandbox` in `earful version --json` and the warning at start (design 13); the rule that only a worker
  with Landlock may load a model outside the catalogue's formats (design 4). Tests first

## 5. Builds and release

- [ ] 5.1 `scripts/release.ts`: one service build per architecture, `libexec/earful-transcribe`, `-v3` and
  `-vulkan`; the instruction scan on the worker builds; the smoke test runs the sandbox self-test on the built
  binaries; `binary_bytes` covers the folder. Tests first in `release.test.ts`
- [ ] 5.2 `nix/earful.nix` and `.cargo/config.toml` build the worker variants; the mod's install keeps `libexec/`
  (check its unpacking and its test)

## 6. Tests across the boundary

- [ ] 6.1 Model tests (`just model-test`) through the worker, on x86_64 and aarch64; the by-hand run on the two-GPU
  machine before the release, as for the switch
- [ ] 6.2 The crash journey (design 12), its storyboard compared with the board if there is one
- [ ] 6.3 Perf: `worker_start_ms.cpu`, `worker_start_ms.vulkan`, `worker_restart_ms` and `ipc_ms.5min` in
  `metrics.json` with the budgets of design 14; `rss_peak_mib` over both processes; a by-hand `just perf-run` on
  agentbox before and after, recorded in the pull request

## 7. Docs

- [ ] 7.1 `docs/architecture.md` §1 and §5 (the worker, the process model), Earful's README (what the sandbox does,
  `earful version --json`), CONTRIBUTING (building and finding the worker), `modules/earful/CHANGELOG.md` under
  `## Unreleased`

## 8. Follow-ups

- [ ] 8.1 Notes in `add-dictation-pause`, `add-stop-on-silence` and `add-chunked-transcription` designs: the live
  voice activity model and chunks go through the worker (`mode: vad`, `cut`; design 6)
- [ ] 8.2 Issue #99's ship date met: the worker is in an Earful release by 2027-06-19; the speech review file's
  re-review entry updated by its owner (supply-chain pull request)

## 9. Archive

- [ ] 9.1 Archive the change, in a pull request of its own
