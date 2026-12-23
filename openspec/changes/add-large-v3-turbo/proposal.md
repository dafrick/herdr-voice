# Proposal

## Why

Earful's catalogue stops at `medium`. Whisper large-v3-turbo is large-v3 with 4 decoder layers instead of 32: close to
large-v3's accuracy at a fraction of its cost, and the default of several other dictation tools. People with a GPU or
a fast CPU should be able to pick it.

## What Changes

- The catalogue gains `large-v3-turbo`: `ggml-large-v3-turbo.bin` from `ggerganov/whisper.cpp`, the same source,
  commit and format (`.bin`, f16, not quantised) as every other entry, with its size and SHA-256 compiled in.
  Multilingual only; there is no English-only turbo.
- Setup and the settings list it, as they list every catalogue model, with its download size.
- The default stays `base`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `earful/speech-transcription`: a requirement that the catalogue offers `large-v3-turbo`.

## Impact

- Earful: one catalogue entry and its test; README model table; change log.
- Mod: no code change; its unit tests gain the new model.
- Protocol, schema and config: unchanged (`models.list` already lists every entry).
