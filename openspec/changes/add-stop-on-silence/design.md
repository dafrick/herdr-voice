# Design

## Context

Earful loads the Silero voice activity model with the speech model and runs it once, after the stop, to trim
silence and to end a recording with no speech as `no_speech` (`transcribe/vad.rs`). `add-dictation-pause` plans a
live speech detector in the `segment` stage that pauses on quiet and never ends the dictation by itself, except
after 10 minutes paused, when it keeps the text without delivering it. This change adds an optional stop on quiet
and must not break that promise.

## Decisions

### 1. Off by default
The owner prefers pressing the key to start and to finish. A stop on quiet is for those who ask for it, so
`stop_after_quiet_s` is 0 until the person sets it.

### 2. Silero on the live audio
The segment stage feeds 32 ms frames of 16 kHz audio to Silero as they arrive, through the speech engine worker
(`isolate-speech-engine` design 6: a job with `mode: vad`, whose replies are the probabilities per frame; the
service links no engine), with the thresholds of
`docs/research/chunked-transcription.md` section 7: speech at p ≥ 0.50, back to quiet at p < 0.35, 60 ms of
speech before a region counts. One frame costs well under a millisecond on a CPU, so this adds no wait. The
model is already in memory; without it (test builds with `Vad::Off`) the feature is not offered.

- *Alternative: the energy detector `add-dictation-pause` starts with.* Breathing, typing and a fan keep it awake,
  so a stop would not come. Silero is already loaded, so there is no reason to start with the weaker one.

### 3. One quiet clock for pause and stop
The session keeps the time since the last speech frame. Two thresholds read it:

| Pause | Stop | What happens after the last speech |
|---|---|---|
| off | off | nothing; today's behaviour |
| 3 s | off | paused at 3 s; ends kept, undelivered, after 10 min paused (`add-dictation-pause`) |
| off | 2 s | finishes at 2 s and delivers |
| 3 s | 8 s | paused at 3 s, finishes at 8 s and delivers |
| 3 s | 2 s | finishes at 2 s, never pauses |

Speech before the stop time resets the clock, so a resumed dictation keeps going. When `add-dictation-pause`
lands, its detector is this one.

### 4. What a stop on quiet does
It is a finish without send: the session moves to `transcribing` and delivers to the start target. That it never
sends is the owner's decision (2026-12-23). The outcome is the usual one (`inserted`, `fallback_copied`, …) with
note `stopped_quiet`, so a client can say why it ended. The trailing quiet is cut to 300 ms after the last speech
before transcription, so Whisper is not given silence.

### 5. Quiet before the first speech
The clock starts at the first speech. Before it, a dictation records until the person finishes or the limit
ends it, as today; it then ends `no_speech` if nothing was said.

## Risks / Trade-offs

- [A thinking pause ends the prompt early] → Off by default; the person picks the length. With a pause time below
  the stop time, a pause shows first, so the person sees it coming.
- [Background speech, a radio or a colleague, keeps it from stopping] → The limit still ends it; the person can
  finish by hand.
- [A stop on quiet sends a half prompt] → It never presses Enter (decision 4); the person reads before sending.
