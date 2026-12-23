# Proposal

## Why

Earful's catalogue stops at `medium`. Whisper large-v3-turbo is large-v3 with 4 decoder layers instead of 32: close to
large-v3's accuracy at a fraction of its cost, and the default of several other dictation tools. People with a GPU or
a fast CPU should be able to pick it.

## What Changes

- The catalogue gains `large-v3-turbo`: `ggml-large-v3-turbo.bin` from `ggerganov/whisper.cpp`, the same source,
  commit and format (`.bin`, f16, not quantised) as every other entry, with its size and SHA-256 compiled in.
  Multilingual only; there is no English-only turbo.
- It always runs on the CPU, whatever the `backend` setting: the engine's Vulkan path gives wrong text for large
  models (an upstream report is pending). A catalogue flag, `cpu_only`, says so; protocol 1.4.0 lists it in
  `models.list`.
- Setup and the settings list it with its size and a hint ("Most accurate. Slow on most laptops. Runs on the
  CPU."); "Run on" says when the selected model runs on the CPU.
- The default stays `base`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `earful/speech-transcription`: a requirement that the catalogue offers `large-v3-turbo`, on the CPU only.
- `herdr-voice/herdr-app-ui`: the model hint and the "Run on" line for a CPU-only model.

## Impact

- Earful: the catalogue entry and its `cpu_only` flag, the engine's device choice, the CLI's model list; README
  model table; change log.
- Protocol 1.4.0: `ModelEntry.cpu_only`, optional. Config unchanged.
- Mod: model hints, sizes in GB, the "Run on" line; change log.
