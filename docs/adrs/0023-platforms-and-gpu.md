# 0023. Target Linux first, with GPU through Vulkan and CPU fallback

- Status: Accepted
- Date: 2026-12-19
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: switch-to-transcribe-cpp
- Supersedes: [0017](0017-platforms-and-gpu.md)
- Overrides: none
- Enforced by: review

## Summary

In the context of herdr-app users on Linux, macOS and Windows, facing limited time and very different audio and
GPU stacks per OS, we decided to ship Linux first (x86_64 and arm64, glibc 2.35 baseline) with GPU acceleration
through the speech engine's Vulkan backend, a GPU that Earful chooses, and an automatic CPU fallback, then macOS
(Metal), then Windows, and not all platforms at once nor separate CPU and GPU downloads, to achieve one fast
download that works for every herdr user on Linux, accepting that macOS and Windows users wait.

## Context

This record restates ADR 0017 for the speech engine of ADR 0022. ADR 0017 named whisper.cpp's Vulkan backend;
transcribe.cpp has one built on the same ggml code. Nothing else about the platforms changes.

herdr-app on Linux already requires a desktop session and a working Vulkan driver, so every herdr user has Vulkan.
On a 4-core CPU the small Whisper model takes about 4 s per 30 s of audio and large-v3-turbo about 24 s; a GPU
makes the larger models practical. CUDA builds are large and add licence questions. Audio on Linux goes through
ALSA, which PipeWire and PulseAudio both provide. Earful should also run on machines without herdr.

A machine can have more than one GPU. Which one is faster is not something a library can tell from the device
type: on a laptop tested for ADR 0022, the discrete GPU was half as fast as the integrated one.

## Options considered

1. **All three OSes in the first release**: wider reach, but triples audio, packaging and testing work up front.
2. **Separate CPU and Vulkan downloads**: smaller files, but people pick the wrong one.
3. **One Linux build with Vulkan and CPU fallback**: works for every herdr user; GPU used when available.
4. **Ship CUDA too**: fastest on NVIDIA, but large and licence-bound; left to source builds.

## Decision

- Releases MUST include Linux x86_64 and aarch64 builds, built against glibc 2.35, with the speech engine's
  Vulkan backend (ADR 0022) and a fallback to CPU when no Vulkan device starts.
- Earful MUST choose the GPU itself, by a rule it states and tests, and MUST NOT leave the choice to the engine's
  automatic policy.
- The Vulkan loader SHOULD be optional at run time, so Earful also starts on machines without one.
- macOS (Apple Silicon, Metal) follows; Windows (x64, Windows 10 or newer) after that.
- CUDA MAY be offered as a build-from-source feature.
- On Linux, Earful MUST NOT need any system library other than `libasound.so.2`.

## Consequences

- One download per CPU architecture; GPU speed for every herdr user.
- The GPU Earful picks may not be the fastest on every machine; a setting to pick another one can follow.
- macOS needs a microphone permission story before release.
- CI must build on an old base image, build and test aarch64, and test the CPU fallback.

## Links

- ADR 0008, ADR 0017, ADR 0022, `docs/architecture.md` §7a, `docs/research/chunked-transcription.md`.
