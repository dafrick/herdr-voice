# 0014. Run speech and cleanup models with whisper.cpp and llama.cpp

- Status: Superseded by [0022](0022-run-speech-with-transcribe-cpp.md)
- Date: 2026-12-13
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: review

## Summary

In the context of local transcription and optional local text cleanup in a Rust service, facing the need to run on
ordinary CPUs and use GPUs where present, we decided to use whisper.cpp (through `whisper-rs`) for speech and
llama.cpp (through `llama-cpp-2`) for cleanup, and not Python runtimes nor cloud APIs, to achieve fast local
inference with one build story for both, accepting native C++ dependencies in our build.

## Context

OpenAI's Whisper models are open and accurate; whisper.cpp runs them in C++ on CPU, Vulkan, Metal and CUDA, and
includes voice detection. llama.cpp, from the same project family, runs small language models the same way. Both
have maintained Rust bindings. Research for chunked transcription measured whisper.cpp on a 4-core CPU at about
1 s per 30 s window for the base model.

## Options considered

1. **faster-whisper / PyTorch**: strong, but needs Python and large runtimes (ADR 0008).
2. **ONNX Runtime**: one runtime for both kinds of model, but Whisper decoding is more work and GPU support
   differs per platform.
3. **whisper.cpp + llama.cpp**: local, quantised models, same build and GPU options for both.

## Decision

whisper.cpp and llama.cpp MUST be linked statically through `whisper-rs` and `llama-cpp-2`. Models MUST come from a
fixed catalogue compiled into Earful, with sizes and SHA-256 checksums, downloaded once. GPU backends follow
ADR 0017. The engine feeds the models through the pipeline (ADR 0015).

## Consequences

- One toolchain (CMake, a C++ compiler) builds both; CI builds them for every target.
- Upgrading whisper.cpp comes through `whisper-rs` releases; we track them.
- Model files are large (75 MB to 1.6 GB); setup shows sizes before downloading.

## Links

- ADR 0008, ADR 0013, ADR 0017, `docs/research/chunked-transcription.md`.
