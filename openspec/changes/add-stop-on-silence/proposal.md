# Proposal

## Why

Some people want to say a prompt and have the dictation end by itself when they stop talking, with no key to
press. Other Linux dictation tools for herdr offer it: abhishekrana's herdr-dictate
(`silence.trailing_secs`, https://github.com/abhishekrana/herdr-dictate), NebulaTris's herdr-voice (1.4 s,
https://github.com/NebulaTris/herdr-voice) and grantstephens's voice recipe
(https://github.com/grantstephens/herdr-recipes). Today Earful's voice activity model (Silero) runs only after
the stop, to trim and reject silence; the person must always finish by hand.

The owner wants this as an option. Pressing the key to start and again to finish stays the default, and
`add-dictation-pause` keeps its promise that going quiet to think loses nothing.

## What Changes

- A new setting, "Stop when quiet for", off by default. When on, a recording dictation finishes by itself after
  the chosen seconds without speech (choices Off, 1.5, 2, 3, 5 and 8 s; any value from 1 to 60 s in
  `config.toml`).
- Quiet counts only after the first speech, so a person who takes a moment to start is not cut off.
- A stop on quiet finishes like ■: the text goes to the start target. It never presses Enter, even when send is
  the default (`add-send-immediately`), because the person asked for nothing. That a stop on quiet never sends
  is the owner's decision (2026-12-23).
- The speech detector is the Silero voice activity model Earful already loads, now also run on the live audio.
- **With `add-dictation-pause`**: both settings read one quiet clock that starts at the last speech. The dictation
  pauses at the pause time and stops at the stop time. With both on, a stop time longer than the pause time means
  "pause to think, and finish if I stay quiet this long"; a stop time at or below the pause time stops without
  pausing. With stop off, the pause behaves exactly as `add-dictation-pause` says.

Depends on `add-voice-dictation`. Works with `add-dictation-pause` and `add-send-immediately` when present; neither
needs this change.

## Capabilities

### New Capabilities

- `earful/stop-on-silence`: the setting, the quiet clock, the stop and how it combines with a pause.
- `herdr-voice/stop-on-silence-ui`: the setting in the popup and what the control shows after a stop on quiet.

### Modified Capabilities

None. A manual finish, cancel, the recording limit and the toggle key behave as before.

## Impact

- Protocol additions (minor protocol version): config `stop_after_quiet_s` (0 = off), note `stopped_quiet`,
  feature `stop_on_quiet`.
- Earful: Silero run on the live audio in the `segment` stage (shared with `add-dictation-pause` and, later,
  `add-chunked-transcription`); a quiet clock in the session.
- Mod: one setting in the popup.
