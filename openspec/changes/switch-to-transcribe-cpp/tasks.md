# Tasks

## 1. Before the switch (works with whisper-rs)

- [ ] 1.1 No-speech baseline: a model test that feeds silence, the synthetic noises, the four noise fixtures and each speech fixture followed by 5 s of silence or fan noise straight to the model (a test-mode-only option past the energy gate and the voice activity model), for `tiny` and `base` on the CPU, with today's outcomes in `tests/models/no-speech-baseline.json` (design 7)
- [ ] 1.2 Start the service without `TRANSCRIBE_*` variables: `spawn_service`, the exec in `variant::start`, and one re-exec of `serve` without `libexec/`; a test with `TRANSCRIBE_DUMP_DIR` set (design 4)
- [ ] 1.3 Refuse a GGUF file before a model load (`error_model`), and a unit test that every catalogue entry is a `.bin` (design 5)
- [ ] 1.4 An aarch64 job in the model test workflow, on `ubuntu-22.04-arm` (design 10)
- [ ] 1.5 `harden-dependency-use` task 3.1 (the hash check before every load) has landed; the switch checks that the Whisper and voice activity models both pass through it

## 2. cargo-vet audits (owner approval)

- [ ] 2.1 Audits of `transcribe-cpp`, `transcribe-cpp-sys` and `transcribe-cpp-types` 0.6.0 at `safe-to-deploy`, AI-agent, human review pending; the full reports in the speech review file without the withheld detail; the re-audit triggers in the notes (every version, a crates.io owner change, a new `ggml/UPSTREAM` commit, a new model family); the pull request lists the audits awaiting the owner's approval (design 12)
- [ ] 2.2 The owner has approved the three audits on his review page, and `who` and the notes say so

## 3. The switch (one pull request)

- [ ] 3.1 Tests first: `english` refused by the engine's language lookup; the device choice over a device list; the per-segment rule on synthetic segments (no sound and low confidence dropped, a quiet confident word kept); the instruction scan on a baseline library with and without AVX
- [ ] 3.2 `transcribe-cpp = "=0.6.0"`, default features off, `vulkan` feature; whisper-rs and whisper-rs-sys removed; `deny.toml` bans whisper-rs, whisper-rs-sys and llama-cpp-sys-2 (design 1, 2)
- [ ] 3.3 `transcribe/` on transcribe-cpp, rebuilt from `poc/transcribe-cpp`: `no_mmap` for every model, the device choice, the per-segment no-speech rule, language codes, cancel through the library's token without a helper thread, logging off once, the prompt without `<|...|>` terms (design 4, 6–9)
- [ ] 3.4 Build settings: `TRANSCRIBE_CMAKE_ARGS` in `.cargo/config.toml`, `nix/earful.nix` and `release.ts` `buildEnv` per variant, the `GGML_*` lines removed; `cpu_features` from the recorded settings; the instruction scan of the baseline and v3 libraries; no bindgen; the stray-variable test with `TRANSCRIBE_DIR`, `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS`; the whisper-rs-sys bindings check removed, and its requirement in `harden-dependency-use` (design 3)
- [ ] 3.5 Supply chain: the whisper-rs and whisper-rs-sys exemptions removed, `cargo vet prune`; the pull request names the supply-chain changes awaiting the owner's approval
- [ ] 3.6 `advisory-watch` lists `handy-computer/transcribe.cpp`'s repository advisories (design 2)
- [ ] 3.7 THIRD-PARTY-NOTICES: transcribe.cpp, its ggml, miniz and Silero VAD instead of whisper.cpp
- [ ] 3.8 Docs: Earful's README (the engine) and CONTRIBUTING ("Building whisper.cpp" becomes the engine's build: `TRANSCRIBE_CMAKE_ARGS`, when CMake reruns), `docs/architecture.md`, and the ADR 0014 and 0017 references in code comments, `about.toml` and docs pointed at ADR 0022 and 0023
- [ ] 3.9 `just check`, `just model-test` (the no-speech baseline passes), the release dry run green on x86_64 and aarch64, and a run on a machine with an iGPU and a discrete GPU recorded in the pull request
- [ ] 3.10 `modules/earful/CHANGELOG.md` under `## Unreleased`: the new engine and version, faster on CPU with less memory, damaged models fail cleanly, the same GPU as before, language codes only, the new and removed cargo-vet entries, and that no release ships it while an audit is pending

## 4. Process isolation

- [ ] 4.1 Process isolation: an OpenSpec change for a transcribe.cpp worker process proposed by 2027-03-31, to ship by 2027-06-19 or before any GGUF or user-supplied model, whichever comes first (design 13)

## 5. Archive

- [ ] 5.1 Archive the change, after `add-voice-dictation` (whose `speech-transcription` spec the language delta modifies)
