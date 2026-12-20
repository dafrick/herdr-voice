# 0022. Run speech models with transcribe.cpp

- Status: Accepted
- Date: 2026-12-19
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: switch-to-transcribe-cpp
- Supersedes: [0014](0014-whisper-cpp-and-llama-cpp.md)
- Overrides: none
- Enforced by: `deps-check`, `vet-check`, `test`, review

## Summary

In the context of local transcription in a Rust service, facing unsound safe functions in whisper-rs, loader
bugs in the whisper.cpp it bundles and no whisper-rs release for nine months, we decided to run speech models with
transcribe.cpp through `transcribe-cpp`, linked statically, alone in its package, pinned exactly and loading only
catalogue models in formats it parses defensively, and not to patch whisper-rs nor to move to ONNX or candle, to
achieve a safer and faster engine for the same models, accepting a young engine that one person maintains, with no
private security channel and frequent releases.

## Context

ADR 0014 chose whisper.cpp through `whisper-rs` for speech and llama.cpp through `llama-cpp-2` for the planned
local cleanup. The deep dependency audit of 2026-12-19 found several whisper-rs functions that are unsound though
marked safe, and loader bugs in whisper.cpp 1.8.3 that a damaged model file reaches, some of them fixed only in
1.9.5 or later. whisper-rs has had no release since 2026-03, so getting those fixes means patching its `-sys` crate
ourselves.

transcribe.cpp (MIT, `handy-computer/transcribe.cpp`) runs Whisper, Parakeet and about 20 other model families on
ggml, with a Rust binding published by the same project. It loads the very `.bin` Whisper and Silero files
Earful's catalogue pins. Its audit and a proof of concept on Earful found: loaders that check every length and
shape, C++ exceptions caught at the C API, a Rust wrapper without the whisper-rs flaws, a current ggml, and on
Earful's fixtures the same transcripts, faster on CPU with less memory. Its weaknesses are governance: one person
writes nearly all of it, there is no security policy or private reporting, nothing is fuzzed, the crates are
published with a long-lived token, and before 1.0 every minor release may break the API. Its GGUF loaders are the
newer, less hardened part.

Every engine built on ggml bundles its own copy. Two copies in one binary export the same symbols, and the linker
keeps only one of each: code compiled against one copy then runs against the other. Separate binaries in one Cargo
package do not help, since a `-sys` crate's link directives apply to the whole package.

## Options considered

1. **Stay on whisper-rs, with a patched whisper.cpp 1.9.6** (the plan in `harden-dependency-use`): a broad
   upstream and a small diff, but whisper-rs's unsound functions stay behind lints, some loader bugs stay open
   upstream, and every whisper.cpp release means patching a crate ourselves.
2. **transcribe.cpp through `transcribe-cpp`**: the audit's safer code, the same model files, faster on CPU, and
   newer model families for later; but a one-person project with fast releases.
3. **ONNX Runtime (`ort`, sherpa-onnx) or candle**: a different model format and decoding work of our own, and a
   much larger change, for no gain the audit could show.
4. **transcribe.cpp in a separate worker process from the start**: the strongest isolation, but it delays the
   switch for work that can follow on its own schedule.

## Decision

- Earful MUST run its speech models (Whisper and the Silero voice activity model) with transcribe.cpp through
  `transcribe-cpp`, linked statically. GPU backends follow ADR 0023. The engine feeds the models through the
  pipeline (ADR 0015).
- A Cargo package MUST NOT link more than one copy of ggml. whisper-rs and whisper-rs-sys MUST NOT come back,
  and any other crate that bundles ggml MUST NOT be a dependency of a package that links transcribe.cpp; it lives
  in a package and a process of its own, or not at all.
- A release MUST NOT ship whisper-rs, the first release included: the release build and its dry run MUST refuse a
  dependency graph that holds whisper-rs or whisper-rs-sys, so releases wait for the switch.
- `transcribe-cpp` MUST be pinned to one exact version with its default features off. Every version bump MUST be
  audited again (ADR 0020, tier 3, with the engine's C++ at tier 2) before it merges.
- Models MUST come from Earful's fixed catalogue, with sizes and SHA-256 checksums, downloaded once and checked
  again before every load. A model format the audit found not hardened enough MUST NOT be catalogued until a fixed
  release is audited again; today that is every GGUF model.
- Earful MUST NOT let the person's environment change how the engine is built or how it runs: build settings come
  only from the build itself, and the service starts without the engine's run-time variables.
- The engine SHOULD move into a worker process of its own; this MUST be done before Earful loads any model outside
  the `.bin` formats it loads today or any model the person supplies.
- This record does not decide the runtime for local cleanup models that ADR 0014 named;
  `add-transcript-cleanup` decides it, in a record of its own, within the rule on ggml copies above.

## Consequences

- No release ships whisper-rs, the first release included: the release build and its dry run refuse a dependency
  graph that holds it (the release gate in `scripts/release.ts`, whose tests `test` runs), so releases wait for the
  switch.
- Transcription is faster on CPU and uses less memory; a damaged model fails cleanly instead of crashing the service.
- Earful depends on a one-person upstream. Releases come every week or two, and each bump costs an audit. Earful
  watches its releases and issues, and reports security problems to the maintainer directly.
- Some data whisper-rs gave is not in the safe API (a per-segment no-speech probability); Earful works without it
  or waits for upstream to add it, never with `unsafe` code of its own (ADR 0005).
- The planned in-process llama.cpp for cleanup cannot share the package; `add-transcript-cleanup` has to run it
  in another package and process, or find another way.
- New model families (Parakeet, streaming models) become possible, but each needs a GGUF model, so they wait for
  the upstream fix, its audit and process isolation.

## Links

- ADR 0005, ADR 0008, ADR 0013, ADR 0015, ADR 0020, ADR 0023.
- `openspec/changes/switch-to-transcribe-cpp/` (design, the audit's conditions, the proof of concept's results).
- transcribe.cpp: https://github.com/handy-computer/transcribe.cpp
- `docs/research/chunked-transcription.md`.
