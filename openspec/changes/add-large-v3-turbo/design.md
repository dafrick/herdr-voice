# Design

## Context

The catalogue (`modules/earful/crates/earful/src/models/catalogue.rs`) lists the f16 `.bin` files of
`ggerganov/whisper.cpp` at one pinned commit, `5359861c`, which is still that repository's head. ADR 0022 and
`switch-to-transcribe-cpp` design 5 keep GGUF models out of the catalogue until the GGUF hparam gap is fixed and
audited again, and a unit test fails on any entry that is not a `.bin`.

## Decisions

### 1. The file: `ggml-large-v3-turbo.bin`, f16

The same repository and commit offer `ggml-large-v3-turbo.bin` (f16, 1,624,555,275 bytes), `-q8_0` (874 MB) and
`-q5_0` (574 MB). Every other entry is f16 and none is quantised, so the f16 file it is. No GGUF file is an option
(ADR 0022). Its size and SHA-256 are the Git LFS values Hugging Face reports for the commit; the file was downloaded
and hashed on 2026-12-23 and matched (`1fc70f77…2bc69`), and it starts with ggml's `lmgg` magic, which Earful's
format allowlist accepts.

Alternative: q5_0, a third of the download. Rejected for now: it would be the catalogue's only quantised entry, and
on this CPU the research in `docs/research/chunked-transcription.md` found q5_0 turbo no faster (about 24 s per
30 s window).

### 2. Its id is `large-v3-turbo`

The id is the file name without `ggml-` and `.bin`, as for every entry, so the URL rule in `Catalogue::builtin`
holds. It is multilingual; there is no English-only turbo. It is listed last, after `medium.en`.

### 3. Not the default

Measured on agentbox (Xeon E3-1505M v6, 4 cores, x86-64-v3 build; `tests/perf` with the model in the `base` role;
median of 3; the box was shared, 1-minute load 2 to 5):

| | base | medium | large-v3-turbo |
|---|---|---|---|
| Stop to text, 5 s of speech, CPU | 1.2 s | 12.5 s | 19.4 s |
| Real-time factor, CPU | 0.10 | 1.25 | 1.69 |
| Peak memory (RSS), CPU | 236 MiB | 1742 MiB | 1693 MiB |
| Model load, CPU | 0.12 s | 1.39 s | 1.52 s |
| Stop to text, Intel HD P630 (Vulkan) | 1.7 s | 17.7 s | over 60 s, wrong text |
| WER "The Raven" (en), CPU | 0 % | 0 % | 0 % |
| WER "Erlkönig" (de), CPU | 22.6 % | 6.5 % | 3.2 % |

Turbo is the most accurate (German), but on this CPU it is slower than `medium` and slower than real time, so the
default stays `base` and the README says it is the slowest. The mod needs no change: setup and the settings list
every catalogue model with its size, and setup's "a larger model" offer now goes from `medium` to turbo.

## Risks / Trade-offs

- [Vulkan] On the Intel HD P630 turbo ran about 90 s per fixture and returned one wrong word ("repe") for every
  fixture; `medium` on the same GPU was right. On the Quadro M2200 (NVK) it was right on "The Raven" in 67 s, then
  failed on the next fixture. With `backend = auto` a person with such a GPU who picks turbo gets wrong text. →
  The change log names it as a known limit with `backend = cpu` as the way round; the owner decides before merge
  whether that is enough or turbo waits for a fix.
- [Download] 1.6 GB. → The size is shown before the download, as for every model.
