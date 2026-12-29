# Tasks

## 0. Release gate (first)

- [x] 0.1 Tests first in `scripts/release.test.ts`: a resolved dependency graph holding `whisper-rs` or `whisper-rs-sys` is refused, with an error naming `switch-to-transcribe-cpp`; one without them passes. Then the check in `scripts/release.ts`, run by the release build and the release dry run before anything is built (design 15). The first Phase 2 pull request, so no release goes out until the switch lands

## 1. Before the switch (works with whisper-rs)

- [x] 1.1 No-speech baseline: a model test that feeds silence, the synthetic noises, the four noise fixtures and each speech fixture followed by 5 s of silence or fan noise straight to the model (a test-mode-only option past the energy gate and the voice activity model), for `tiny` and `base` on the CPU, with today's outcomes in `tests/models/no-speech-baseline.json` (design 7)
- [x] 1.2 Start the service without `TRANSCRIBE_*` variables: `spawn_service`, the exec in `variant::start`, and one re-exec of `serve` without `libexec/`; a test with `TRANSCRIBE_DUMP_DIR` set (design 4)
- [x] 1.3 Refuse a GGUF file before a model load (`error_model`), and a unit test that every catalogue entry is a `.bin` (design 5)
- [x] 1.4 An aarch64 job in the model test workflow, on `ubuntu-22.04-arm` (design 10)
- [x] 1.5 `harden-dependency-use` task 3.1 (the hash check before every load) has landed; the switch checks that the Whisper and voice activity models both pass through it

## 2. cargo-vet audits (owner approval)

- [x] 2.0 The whisper-rs exemption is a bridge (whisper-rs-sys has an approved audit, which goes with the crate in the switch): its notes say "Development builds only until the switch to transcribe-cpp merges; never in a release (release gate)". `vet-check` accepts the pending marker until 2027-01-19; if the switch has not merged by then, the owner approves the bridge on those terms (design 12)
- [x] 2.1 Audits of `transcribe-cpp`, `transcribe-cpp-sys` and `transcribe-cpp-types` 0.6.0 at `safe-to-deploy`, AI-agent, human review pending; the full reports in the speech review file, where every passage of the audit that describes the withheld finding (the summary, the findings table row, the two remediation items and §4.6, and its mentions in the risk assessment, the comparison table and the conditions) becomes the one agreed phrase "a GGUF hparam validation gap found in our audit; upstream report pending", the same in the cargo-vet notes, checked before the pull request is pushed; the re-audit triggers in the notes (every version, a crates.io owner change, a new `ggml/UPSTREAM` commit, a new model family); the pull request lists the audits awaiting the owner's approval (design 12)
- [x] 2.2 The owner has approved the three audits on his review page, and `who` and the notes say so

## 3. The switch (one pull request)

- [x] 3.1 Tests first: `english` refused by the engine's language lookup; the device choice over a device list; the per-segment rule on synthetic segments (no sound and low confidence dropped, a quiet confident word kept; as built, no sound alone drops a segment and quiet speech is tested instead, design 7); the prompt drops `<|...|>` terms; every model's load options have `no_mmap` on; the instruction scan on a baseline library with and without AVX
- [x] 3.2 Only after 2.2 (ADR 0020: no crate is accepted on a pending audit alone), and the pull request merges only then: `transcribe-cpp = "=0.6.0"`, default features off, `vulkan` feature; whisper-rs and whisper-rs-sys removed; `deny.toml` bans whisper-rs, whisper-rs-sys and llama-cpp-sys-2 (design 1, 2)
- [x] 3.3 `transcribe/` on transcribe-cpp, rebuilt from `poc/transcribe-cpp`: `no_mmap` for every model, the device choice, the per-segment no-speech rule (no sound alone, design 7), language codes, cancel through the library's token without a helper thread, logging off once and `clippy.toml` banning `transcribe_cpp::init_logging` instead of `whisper_rs::print_system_info`, the prompt without `<|...|>` terms (design 4, 6–9)
- [x] 3.4 Build settings: `TRANSCRIBE_CMAKE_ARGS` in `.cargo/config.toml`, `nix/earful.nix` and `release.ts` `buildEnv` per variant, the `GGML_*` lines removed; `cpu_features` from the recorded settings; the instruction scan of the baseline and v3 libraries; no bindgen; the stray-variable test with `TRANSCRIBE_DIR`, `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS`; the whisper-rs-sys bindings check removed (its requirement goes by this change's `REMOVED` delta) (design 3, 11)
- [x] 3.5 Supply chain: the whisper-rs and whisper-rs-sys bridge exemptions removed, `cargo vet prune`; the pull request names the supply-chain changes awaiting the owner's approval
- [x] 3.6 `advisory-watch` lists `handy-computer/transcribe.cpp`'s repository advisories (design 2)
- [x] 3.7 THIRD-PARTY-NOTICES: transcribe.cpp, its ggml, miniz and Silero VAD instead of whisper.cpp
- [x] 3.8 Docs: Earful's README (the engine) and CONTRIBUTING ("Building whisper.cpp" becomes the engine's build: `TRANSCRIBE_CMAKE_ARGS`, when CMake reruns), `docs/architecture.md`, and the ADR 0014 and 0017 references in code comments, `about.toml` and docs pointed at ADR 0022 and 0023
- [x] 3.9 `just check`, `just model-test` (the no-speech baseline passes), the release dry run green on x86_64 and aarch64, and a run on a machine with an iGPU and a discrete GPU recorded in the pull request. Release-blocking, not merge-blocking: the switch merges without it, and the GPU run must pass before Earful's 0.1.0 tag. Done 2026-12-21 (#128); the owner accepted tiny missing speech in heavy noise on the Intel iGPU as a known limit
- [x] 3.10 `modules/earful/CHANGELOG.md` under `## Unreleased`: the new engine and version, faster on CPU with less memory, damaged models fail cleanly, the same GPU as before, language codes only, the new and removed cargo-vet entries, and that no release ships it while an audit is pending
- [x] 3.11 Earful's release dry run joins `required` (fast-checks design 3): move it into a `ci.yml` job that
  `required` waits for, with `earful-release.yml`'s pull-request paths as its filter, as the mod's `mod-release` job
  already is
- [x] 3.12 Both release dry runs nightly on `main`, skipped when `main` has not moved since the last green run and
  reported through `scripts/ci-issue.ts`

## 4. Process isolation

- [x] 4.1 A tracking issue for process isolation with both dates (#99, filed 2026-12-20) (proposed by 2027-03-31; shipped by 2027-06-19 or before any GGUF or user-supplied model, whichever comes first), and the ship date in the speech review file's re-review entry, so it outlives this change (design 13)
- [x] 4.2 Process isolation: its OpenSpec change for a transcribe.cpp worker process proposed by 2027-03-31 (design 13): `isolate-speech-engine`, proposed 2026-12-25 (#164)

## 5. Archive

- [ ] 5.1 Archive the change, after `add-voice-dictation` (whose `speech-transcription` spec the language delta modifies) and `harden-dependency-use` (whose bindings requirement the `REMOVED` delta removes)
