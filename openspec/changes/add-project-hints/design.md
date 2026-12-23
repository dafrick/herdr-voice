# Design

## Context

The vocabulary list becomes Whisper's initial prompt, `term, term, term.` (`transcribe/prompt.rs`). Whisper reads
at most half its 448-token text context as prompt, 224 tokens, and keeps the end of a longer one. Earful knows no
UI and nothing about herdr (ADR 0006); only the mod and the herdr sink do.

## Decisions

### 1. The mod gathers, Earful only takes terms
Earful gets a generic `hints` list on `dictation.start` and never reads the file system or herdr for them. The mod
knows the target terminal, so it gathers there. Other clients (T3 Code, the CLI's `--hint`) can pass their own
words.

- *Alternative: the client sends a folder and Earful reads it.* Earful would read folders a client names, a wider
  door than a list of words, and would learn about git. Rejected.

### 2. Where the words come from
At start, for the start terminal, in parallel, each with a 200 ms cap so a slow disk never delays recording:

- **Working folder and agent names.** From herdr-app's mod API or herdr-core's terminal info. Which of the two
  exposes them is the first task; if neither does, that part waits for herdr and the change ships with the vocabulary only.
- **Branch.** `git -C <folder> branch --show-current` through `exec`. The full name and its last part after `/`
  (`feat/chunked-joins` gives both and `chunked-joins`).
- **File names.** In a git repo, `git -C <folder> ls-files` limited to the top level and the next one; outside
  git, the folder's own entries. Never hidden names, never more than 30, newest first. Each without its extension
  (`transcribe_cpp.rs` gives `transcribe_cpp`). Tracked files only, so ignored files such as `.env.local` or build
  output never appear.

Terms are cleaned as vocabulary terms are, repeats dropped, and capped at 50 of 80 characters.

### 3. Budget
Earful counts tokens with the loaded model's tokenizer:

1. The person's vocabulary first, as today.
2. Then hints, until the prompt reaches 160 tokens `[TO TUNE]`, leaving room for the 64 tokens of carry-over that
   `add-chunked-transcription` plans. In order: branch, agent names, file names.
3. Hints that do not fit are dropped, never vocabulary.

Hints are placed before the vocabulary, so that if a prompt is still too long the engine's own cut (it keeps the
end) drops hints first.

### 4. Privacy
Names only, gathered on the machine, sent over the local socket (ADR 0013). Earful holds hints with the session and
drops them when it ends; they are not in `config.toml`, history, stats, logs or `dictation.status`. Tests use
synthetic folders.

### 5. On and off
"Use project words" in the popup, on by default, because nothing leaves the machine and hints only bias spelling.
Off, the mod runs no `git` and sends no hints. On by default is the owner's decision (2026-12-23).

- *Alternative: off by default.* Safer if hints hurt accuracy. Not chosen; if tuning shows hints hurt, raise it with
  the owner.

## Risks / Trade-offs

- [Hints bias the model into hearing a file name] → The budget is small; the model test compares word error rate
  with and without hints, and checks that silence with hints still ends `no_speech`.
- [A file name is private] → Names never leave the machine and are never kept; the setting turns it off.
- [A large repo makes `git ls-files` slow] → The 200 ms cap; recording does not wait for it.
