# Proposal

**Status: future, not scheduled.** This records the owner's decision (2026-12-23) so the design is ready when
the work is picked up. Do not start it until the owner schedules it.

## Why

What matters most is that transcription is fast. The owner: "I would want to have chunked transcription so that
when you're done, you get the text instantly." Today Earful transcribes the whole recording after the stop, so the
wait grows with the length of the dictation: a two-minute prompt is four encoder passes after the stop
(`docs/research/chunked-transcription.md` section 1).

Most other dictation tools for herdr show text while you speak: localvoxtral
(https://github.com/T0mSIlver/localvoxtral), abhishekrana's herdr-dictate
(https://github.com/abhishekrana/herdr-dictate), giovannizhu's voice mod
(https://github.com/giovannizhu/herdr-works/tree/main/voice) and plus-/herdr-baa
(https://github.com/plus-/herdr-baa), among others. The owner calls live text a gimmick. We take only what it
gives underneath: most of the work is done before the stop.

## What Changes

- While recording, Earful cuts the audio into chunks at pauses that the voice activity model finds, and
  transcribes each closed chunk at once, in order, on one worker.
- At the stop only the last chunk is left, so the wait after stop is about one chunk's transcription, whatever the
  length of the dictation.
- The text is still delivered once, at the stop. No partial text reaches a client, a terminal or the clipboard.
  Live text while speaking is not a goal.
- The joined text must be as good as transcribing the whole recording: no doubled or dropped words where chunks
  meet.
- Raw audio held in memory stays bounded (about 6 MB) for any length of dictation.
- A config switch falls back to transcribing the whole recording at the stop.
- The nightly performance gate measures the wait after stop on a long dictation, so "instant" has a number.

Depends on `add-voice-dictation` and `switch-to-transcribe-cpp`. Reuses the live speech detector of
`add-dictation-pause` or `add-stop-on-silence`, whichever lands first, and the stop-to-text metric of
`nightly-performance`. Replaces the `segment` stage, as ADR 0015 planned.

## Capabilities

### New Capabilities

- `earful/chunked-transcription`: transcribing while recording, the wait after stop, join quality, memory, and the
  fallback.

### Modified Capabilities

None. Clients see the same states, events and one result; only the wait after stop changes.

## Impact

- Protocol additions (minor protocol version): config `chunked` (default on once this ships), feature `chunked`.
  No new events or states; the result is unchanged.
- Earful: the `segment` stage cuts chunks; a transcription worker that runs while recording; joining before the
  `replace` stage.
- Tests: a long-dictation fixture set with natural pauses and one read without pauses; model tests that compare
  chunked and whole-recording text; new nightly metrics.
- `docs/architecture.md`: the D15 note and the `segment` stage description.
