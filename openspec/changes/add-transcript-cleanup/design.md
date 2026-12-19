# Design

## Context

Transcripts are short (usually under 300 words) and the person waits for them, so cleanup must be fast and
predictable. It must not undo the base change's privacy promise.

## Decisions

### 1. llama.cpp in-process, behind a cargo feature
Use the `llama-cpp-2` crate (llama.cpp bindings), the same build story as whisper-rs (CPU by default, Vulkan /
CUDA features). Load the model in the session process while Whisper runs, and drop it when the session ends.

Note (2026-12-19, `switch-to-transcribe-cpp`, ADR 0022): this no longer works as written. Earful's speech engine is
now transcribe.cpp, which bundles its own ggml, and llama.cpp bundles another; two copies cannot share a binary,
and `deny.toml` bans `llama-cpp-sys-2`. This change has to run llama.cpp in a process of its own, or choose
another runtime, and revisit this decision before it starts.

### 2. A small instruct model, picked by measurement
Candidates are 1–4B instruct models in GGUF Q4 (roughly 1–2.5 GB). Choose by a fixed test set of 50 real
dictations, scoring faithfulness first (no added or dropped content words), then filler removal, then latency on
a mid-range laptop CPU. Target: under 2 s for 100 words. The catalogue lists the chosen model with its checksum.

### 3. Prompt and decoding
A fixed system prompt with rules and few-shot examples; the transcript goes in a delimited block marked as data.
Temperature 0, max tokens 1.5× input tokens, grammar-constrained to plain text (no markdown, no preface). The
vocabulary list is included as "words that may appear".

### 4. Guard rails before trust
After cleanup, compare content words (tokens minus a filler list) between input and output. Reject when more than
15% are missing or more than 15% are new, excluding vocabulary terms. Rejected or timed-out output falls back to
the input. Thresholds are tuned on the test set.

### 5. Remote provider is opt-in and generic
`cleanup.provider = "local" | "remote"`. Remote takes an endpoint, model name and an API key kept in the OS keyring
(`earful cleanup key set`) or read from an environment variable named in config; never stored in config.toml
(ADR 0005). Only HTTPS endpoints are accepted. It sends only the prompt with text.

### 6. last.json keeps three texts
`raw` (Whisper), `replaced` (after rules), `cleaned`. "Copy without replacements" copies `raw`, "Copy original"
copies `replaced`.

## Risks / Trade-offs

- [The model rewrites meaning] → Guard rails, temperature 0, test set in CI on a small model.
- [Latency on CPU] → Timeout fallback; cleanup can be turned off per person; GPU features.
- [Large download] → Separate, optional download shown with its size in setup.

## Open Questions

- Should cleanup be skippable per dictation (for example a modifier on ■)? Start without it.
