# Proposal

**Status: roadmap, not scheduled.** This records the owner's decision (2026-12-23) to put it on the roadmap. Do
not start it until the owner schedules it.

## Why

Prompts to coding agents are full of words Whisper has never seen: the branch being worked on, the files in the
project, the names of the agents. The vocabulary list helps, but only with words the person typed in by hand.
Several other herdr voice tools already feed project words to the model: giovannizhu's voice mod
(https://github.com/giovannizhu/herdr-works/tree/main/voice), plus-/herdr-baa (https://github.com/plus-/herdr-baa),
Dmitiry1921's herdr-mods (https://github.com/Dmitiry1921/herdr-mods) and aliaksandr-haurylau-godel's herdr-voice
(https://github.com/aliaksandr-haurylau-godel/herdr-voice).

## What Changes

- **Per-dictation hints in Earful.** A client may pass a short list of hint terms when it starts a dictation.
  Earful adds them to Whisper's initial prompt alongside the person's vocabulary, for that dictation only.
- **Project words from herdr-voice.** At the start of a dictation the mod gathers, for the terminal it dictates
  into:
  - the git branch of the terminal's working folder;
  - the file and folder names at the top of that folder (tracked files only in a git repo, never hidden ones);
  - the names of the agents running in the workspace.
- **Budget.** Whisper reads at most 224 tokens of prompt. The person's vocabulary comes first and is never cut for
  hints; hints fill what is left of a fixed share of the prompt, and the rest are dropped.
- **Privacy.** Everything stays on the machine. The mod reads names only, never file contents. Hints live in
  memory for one dictation and are never written to config, history, stats or logs.
- **On and off.** A popup setting, "Use project words", on by default. Off, the mod sends no hints and reads
  nothing. The default is the owner's decision (2026-12-23).

Depends on `add-voice-dictation`. Works with `add-chunked-transcription` (its prompt carry-over shares the budget).

## Capabilities

### New Capabilities

- `earful/dictation-hints`: hint terms on a dictation start, how they join the prompt, the budget, and that they
  are never kept.
- `herdr-voice/project-hints`: which project words the mod gathers, from where, and the setting.

### Modified Capabilities

None. The vocabulary list keeps its limits and its meaning.

## Impact

- Protocol additions (minor protocol version): `dictation.start {hints}` (at most 50 terms of 80 characters),
  feature `hints`.
- Earful: the prompt builder (`transcribe/prompt.rs`) takes the hints and counts tokens with the model's tokenizer.
- Mod: gathering at start (`exec` for `git`), the setting in the popup. Needs the target terminal's working folder
  and the workspace's agent names from herdr-app or herdr-core (design 2).
