# Proposal

## Why

Earful runs Whisper through whisper-rs 0.16.0 and whisper.cpp 1.8.3. The deep audit of 2026-12-19 found unsound
safe functions in whisper-rs, and loader bugs in whisper.cpp 1.8.3 that a damaged model reaches, some of them still
open upstream. whisper-rs has had no release for nine months. `harden-dependency-use` answered that with lint bans
and a patched whisper.cpp 1.9.6.

The owner decided on 2026-12-19 to switch instead to transcribe-cpp 0.6.0 (transcribe.cpp, MIT). Its audit rates it
Medium, the same as today, with safer code and weaker governance:

- its `.bin` and Silero loaders check every length and shape; C++ exceptions stop at the C API; the Rust wrapper
  has none of whisper-rs's unsound functions; its ggml is a year newer, with every published GGUF fix;
- one person writes nearly all of it, there is no security policy or private reporting, nothing is fuzzed, and it
  is pre-1.0, with a release every one or two weeks;
- its GGUF loaders are newer and less hardened, with a GGUF hparam validation gap found in our audit; upstream
  report pending. The `.bin` models Earful uses do not reach it.

A proof of concept on the same machine (branch `poc/transcribe-cpp`) showed the switch works with today's catalogue:
word-for-word the same transcripts on CPU, the same voice activity spans, 1.5–2.9 times faster on `base` and
`small`, 18–40% less memory, a faster cancel, and clean errors on 39 damaged models where whisper.cpp aborted or
ran out of memory on 14. It also found what has to change: the build settings, the GPU choice, the lost
per-segment no-speech data, and the language lookup.

## What Changes

- **One engine, all at once.** whisper-rs and whisper-rs-sys go, and transcribe-cpp comes in, in one pull
  request: the two bundle different copies of ggml with the same symbols, which cannot share a binary.
  `deps-check` bans whisper-rs, whisper-rs-sys and any second ggml-bundling crate from coming back. New ADR 0022
  supersedes ADR 0014; new ADR 0023 supersedes ADR 0017 with the engine named neutrally and otherwise the same rules.
- **Pinned, with the defaults off.** `transcribe-cpp = { version = "=0.6.0", default-features = false }`; the
  `vulkan` feature for the GPU build. Every version bump is re-audited before it merges.
- **Build settings through `TRANSCRIBE_CMAKE_ARGS`.** transcribe-cpp-sys ignores `GGML_*` variables. The CPU level
  (baseline without AVX, x86-64-v3) and Vulkan go through `TRANSCRIBE_CMAKE_ARGS` in release, development, CI and
  Nix builds, with `GGML_NATIVE=OFF` always. `TRANSCRIBE_DIR` (which links a prebuilt library) never reaches a
  release build. The release check proves the baseline's ggml has no AVX instructions.
- **Run-time environment.** The service starts without any `TRANSCRIBE_*` variable (`TRANSCRIBE_DUMP_DIR` would
  write audio-derived data to disk). Every model is loaded with memory mapping off (`no_mmap`).
- **Models.** The SHA-256 check before every load (`harden-dependency-use` task 3.1) stays and applies to the new
  engine. The catalogue keeps today's `.bin` files only; Earful refuses to hand a GGUF file to the engine. No GGUF
  model comes into the catalogue until an upstream release closes that gap, that release is re-audited, and the
  engine runs in a process of its own.
- **GPU choice.** Earful picks the Vulkan device itself: the first one ggml lists that is not a software renderer,
  as whisper.cpp did. The library's automatic choice prefers a discrete GPU, which on the test machine was twice as
  slow as the integrated one.
- **No-speech data.** transcribe-cpp's safe API has no per-segment no-speech probability. Earful keeps its filter
  against text invented from silence with the library's own no-speech rule (the same thresholds, per 30 s window),
  the energy gate and the voice activity model as today, and a per-segment rule that uses the segment's energy and
  its tokens' confidence in place of the no-speech probability. A model test feeds the silent and noise fixtures
  straight to the model and must show no regression against today's engine.
- **Languages.** The engine takes language codes only. Config already accepts only `auto` and ISO 639-1 codes;
  whisper.cpp also took full names such as `english`, which the engine now refuses.
- **aarch64.** The aarch64 release build, its smoke test and the model tests run in CI before a release ships the
  new engine.
- **Supply chain.** New cargo-vet audits of transcribe-cpp, transcribe-cpp-sys and transcribe-cpp-types, written by
  an AI agent and marked pending until the owner approves each one on his audit review page. The whisper-rs and
  whisper-rs-sys exemptions go, and so do the entries of crates that only they used (fs_extra, bindgen, clang-sys
  and others the pull request lists).
- **No release ships whisper-rs**, the first release included (the owner, 2026-12-20). The release build and its
  dry run refuse a dependency graph that holds whisper-rs or whisper-rs-sys, naming this change. Until the switch,
  their exemptions are a bridge for development builds only. If the switch slips, releases wait for it.
- **Process isolation, with dates.** transcribe.cpp moves into a worker process of its own. Its OpenSpec change is
  proposed by 2027-03-31, and it ships by 2027-06-19 or before any GGUF or user-supplied model, whichever comes
  first.
- **`harden-dependency-use` shrinks.** Its whisper-rs lint bans (task 3.2) and the whisper.cpp 1.9.6 upgrade (group
  8) are removed, with a note there; the engine-agnostic model hash check (task 3.1) stays there.
- **Docs and records.** Earful's README, CONTRIBUTING and change log, `docs/architecture.md`, THIRD-PARTY-NOTICES,
  and a note in `add-transcript-cleanup`, whose in-process llama.cpp would bring a second ggml.

People notice: faster transcription on CPU and less memory; the same text; the same GPU as before. A hand-edited
config with a language name instead of a code was already refused.

## Non-goals

- **Streaming.** transcribe-cpp can stream with Nemotron (0.6b, English): in the proof of concept it kept up in
  real time on the baseline CPU and on the integrated GPU, about 1 s behind the speech, with text that only grows.
  It is the follow-up to this change: an opt-in English mode in a change of its own, with new protocol events and
  mod UI. It needs a GGUF model, so it waits for the upstream fix, its re-audit and process isolation.
- **Parakeet and other GGUF models**, for the same reason.
- **A device setting** for people who want another GPU than the first one.
- **Process isolation itself**: only its dates are set here.

## Capabilities

### New Capabilities

- `earful/speech-engine`: which engine runs speech, what it may read from the environment and from disk, the GPU it
  runs on, and how text invented from silence is kept out.
- `repo/speech-engine-build`: how every build passes its settings to the engine, and what a release proves about the
  result.

### Modified Capabilities

- `earful/speech-transcription`: the language is a code; full names are refused (from `add-voice-dictation`).
- `repo/release-build-environment`: the whisper-rs-sys shipped-bindings requirement is removed (from
  `harden-dependency-use`, which is archived first).

## Impact

- Earful: `Cargo.toml`, `Cargo.lock`, `clippy.toml`, `transcribe/{mod,whisper,vad,silence}.rs`, `variant.rs`,
  `client.rs`, `cli.rs` (`cpu_features`), `models/` (the GGUF refusal), `tests/models/`.
- Builds: `.cargo/config.toml`, `nix/earful.nix`, `flake.nix`, `scripts/release.ts` and its test, `deny.toml`,
  `scripts/notices.ts`, `.github/workflows/model-test.yml` (an aarch64 job).
- `modules/earful/supply-chain/`: audits, removed exemptions, the speech review file.
- `docs/adrs/`: 0022 and 0023 new; 0014 and 0017 superseded.
- `openspec/changes/harden-dependency-use/` (tasks 3.2 and group 8 removed, spec and design notes) and
  `openspec/changes/add-transcript-cleanup/design.md` (a note).
- Docs: `modules/earful/{README,CONTRIBUTING,CHANGELOG}.md`, `docs/architecture.md`, `THIRD-PARTY-NOTICES`.
- Protocol: none.
