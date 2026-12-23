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

Alternative: q5_0 or q8_0, a third or a half of the download. Rejected: either would be the catalogue's only
quantised entry, and both were slower on the CPU (design 3).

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
| Stop to text, Intel HD P630 (Vulkan) | 1.7 s | 17.7 s | over 60 s, wrong text (design 4) |
| WER "The Raven" (en), CPU | 0 % | 0 % | 0 % |
| WER "Erlkönig" (de), CPU | 22.6 % | 6.5 % | 3.2 % |

Turbo is the most accurate (German), but on this CPU it is slower than `medium` and slower than real time, so the
default stays `base` and the README says it is the slowest. Setup's "a larger model" offer now goes from `medium` to
turbo.

The quantised files from the same commit are smaller but slower here (ggml dequantises on the fly): q8_0 25.8 s
Stop to text and 986 MiB, q5_0 32.6 s and 699 MiB, both with the same 3.2 % German WER. So f16 stays, as the
fastest on the CPU and like every other entry. All runs used the same build (x86-64-v3) and thread rule (4 of 8).

### 4. Large models always run on the CPU: a catalogue flag, `cpu_only`

On Vulkan the engine gives wrong text for large models: "repe" for every fixture on the Intel HD P630, with
large-v3-turbo f16, q8_0 and q5_0 and with large-v3; `base` and `medium` were right on the same GPU and path. On the
Quadro M2200 (NVK) turbo was right once in 67 s, then failed. Reported upstream. The owner decided (2026-12-23) to
ship turbo on the CPU only:

- A catalogue `Entry` has `cpu_only`; `large-v3-turbo` sets it. It is a flag, not a name check, so a later
  `large-v3` sets it too.
- `Models::checked` puts the flag on the `CheckedFile` it hands the engine, and the engine's load then uses no GPU
  device (`device_for`), whatever `backend` allows and without listing the GPUs. It logs one line when a GPU would
  otherwise have been used.
- Protocol 1.4.0 adds `ModelEntry.cpu_only` (left out when false), so a client can say so; `hello.backend` still
  reports the service's own backend. `earful models list` marks the model "(runs on the CPU)".

Alternative: refuse turbo when a GPU is in use. Rejected: it works well on the CPU, which every machine has.

### 5. What the mod shows

- Setup and the model list add a hint after the size: "Most accurate. Slow on most laptops." from the mod's own
  table by id, and "Runs on the CPU." for any `cpu_only` model. The closed model list leaves the hint out.
- Sizes of 1 GB or more read in GB with one decimal ("1.6 GB", "1.5 GB"), as the README does.
- Under "Run on", while the selected model is `cpu_only`: "Now on the CPU (large-v3-turbo runs on the CPU)".

## Risks / Trade-offs

- [Vulkan] Turbo is slow on a CPU like this one's (design 3). → The hint says "Slow on most laptops"; the default
  stays `base`.
- [Download] 1.6 GB. → The size is shown before the download, as for every model.
