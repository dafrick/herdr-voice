# 0017. Target Linux first, with GPU through Vulkan and CPU fallback

- Status: Superseded by [0023](0023-platforms-and-gpu.md)
- Date: 2026-12-13
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: review

## Summary

In the context of herdr-app users on Linux, macOS and Windows, facing limited time and very different audio and
GPU stacks per OS, we decided to ship Linux first (x86_64 and arm64, glibc 2.35 baseline) with GPU acceleration
through Vulkan and an automatic CPU fallback, then macOS (Metal), then Windows, and not all platforms at once nor
separate CPU and GPU downloads, to achieve one fast download that works for every herdr user on Linux, accepting
that macOS and Windows users wait.

## Context

herdr-app on Linux already requires a desktop session and a working Vulkan driver, so every herdr user has Vulkan.
On a 4-core CPU the small Whisper model takes about 4 s per 30 s of audio and large-v3-turbo about 24 s; a GPU
makes the larger models practical. CUDA builds are large and add licence questions. Audio on Linux goes through
ALSA, which PipeWire and PulseAudio both provide. Earful should also run on machines without herdr.

## Options considered

1. **All three OSes in the first release**: wider reach, but triples audio, packaging and testing work up front.
2. **Separate CPU and Vulkan downloads**: smaller files, but people pick the wrong one.
3. **One Linux build with Vulkan and CPU fallback**: works for every herdr user; GPU used when available.
4. **Ship CUDA too**: fastest on NVIDIA, but large and licence-bound; left to source builds.

## Decision

- Releases MUST include Linux x86_64 and aarch64 builds, built against glibc 2.35, with
  whisper.cpp's Vulkan backend and a fallback to CPU when no Vulkan device starts.
- The Vulkan loader SHOULD be optional at run time, so Earful also starts on machines without one.
- macOS (Apple Silicon, Metal) follows; Windows (x64, Windows 10 or newer) after that.
- CUDA MAY be offered as a build-from-source feature.
- On Linux, Earful MUST NOT need any system library other than `libasound.so.2`.

## Consequences

- One download per CPU architecture; GPU speed for every herdr user.
- macOS needs a microphone permission story before release.
- CI must build on an old base image and test the CPU fallback.

## Links

- ADR 0008, ADR 0014, `docs/architecture.md` §7a, `docs/research/chunked-transcription.md`.
