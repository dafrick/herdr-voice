# Proposal

## Why

People stop to think while dictating a long prompt. Today the quiet time uses up the recording limit, and the
long silences give Whisper room to invent words. Closing the mic on a pause would lose the first words when the
person starts again. Instead a pause should mean "you went quiet": recording carries on, the quiet does not count,
and speaking again simply continues.

## What Changes

- After a stretch of quiet (default 3 s, to be tuned, Off possible) the dictation is `paused`. The microphone stays
  open and audio keeps flowing through a short pre-roll buffer, but quiet audio is not kept and does not count
  against the recording limit.
- As soon as speech is detected again the dictation is `recording` again, keeping the second of audio before the
  detected speech so the first syllable is not lost.
- There is no pause button, command or method: pausing and resuming happen only by going quiet and speaking.
- The control shrinks to its small size while paused: a pause icon and "Speak to resume". Hovering shows × and ■;
  the toggle key still finishes.
- A dictation paused for 10 minutes ends, transcribes what it has and keeps the text without delivering it.
- Every pause becomes a segment mark in the pipeline, the natural cut point if chunked transcription is added later
  (ADR 0015).

Depends on `add-voice-dictation`. A pause never ends the dictation by itself, apart from the pause limit. Ending
on quiet is a separate option, off by default, in `add-stop-on-silence`; the two share one quiet clock (its design 3).

## Capabilities

### New Capabilities

- `earful/dictation-pause`: quiet detection, the paused state, resuming on speech and the pause limit.
- `herdr-voice/dictation-pause-ui`: how the control shows a paused dictation and a pause that ran too long.

### Modified Capabilities

None. Finish, cancel and the toggle key behave the same in the paused state.

## Impact

- Protocol additions (minor protocol version): session state `paused`, `Session.paused_total_ms`,
  `Session.speech_ms`, outcome `kept_paused_timeout`, config `pause_after_quiet_s`, feature `pause`.
- Earful: a live speech detector in the `segment` stage; a pre-roll ring buffer; the limit counts speech time only.
- Mod: the small paused state; a setting in the popup.
