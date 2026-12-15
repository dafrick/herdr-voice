# Proposal

## Why

Whisper writes down what was said, including fillers ("um", "so, like"), false starts, missing or odd
punctuation and words it heard wrong ("her door" for herdr). Replacement rules fix known words, but not
mistakes that only make sense from context. A second pass with a language model can tidy the text before it
reaches the agent.

## What Changes

- An optional cleanup step after transcription and replacement rules: a language model removes fillers and
  false starts, fixes punctuation and casing, and corrects words that don't make sense in context, using the
  vocabulary list as hints. It keeps the person's meaning, wording and language, and never adds content.
- Runs locally by default (llama.cpp with a small instruct model, downloaded and checksummed like Whisper
  models). A remote provider can be configured as an explicit opt-in; then only the text, never audio,
  leaves the machine.
- The dictated text is treated as data: instructions inside it are cleaned like any other text, never
  followed.
- Guard rails: if cleanup fails, times out or changes the text too much, the uncleaned text is inserted and
  the person is told.
- The uncleaned text stays recoverable ("Copy original" in the popup).

Depends on `add-voice-dictation`.

## Capabilities

### New Capabilities

- `earful/transcript-cleanup`: the cleanup step, its models and providers, guard rails and settings.
- `herdr-voice/cleanup-ui`: how the control and popup show cleanup.

### Modified Capabilities

None. With cleanup off, behaviour is the base change's.

## Impact

- Protocol additions (minor protocol version, see `docs/architecture.md`): state `cleaning`, `Result.original`, `result.copy` variant `original`, cleanup config keys, cleanup models in `models.*`, feature `cleanup`. Other Earful clients get them too; the herdr-voice mod is the first to show them.

- Earful: a `cleanup` module (llama.cpp through the `llama-cpp-2` crate, optional HTTP provider), a second
  model catalogue, config keys `cleanup.enabled`, `cleanup.provider`, `cleanup.model`.
- Session state gains `cleaning`. last.json keeps raw, replaced and cleaned text.
- Mod: a cleanup section in settings, a "cleaning" look in the control, "Copy original" in the popup.
- Binary size and memory grow; cleanup is a cargo feature that release builds enable.
