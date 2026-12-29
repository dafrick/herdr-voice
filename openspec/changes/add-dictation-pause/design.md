# Design

## Context

The base change keeps one continuous recording per session and checks for speech only after it stops, to report
"Didn't hear anything". This change runs a speech detector while recording and adds `paused`. The review settled
that pausing must never close the microphone and must never need a click.

## Decisions

### 1. The microphone stays open; quiet audio is dropped
While paused, frames still arrive from cpal into a ring buffer holding the last 1 s. Nothing older is kept, so a
long pause costs no memory and gives Whisper no silence to hallucinate on. When speech starts again, the ring
buffer's contents are appended before the new speech, so a soft first syllable survives the detector's reaction
time.

- *Alternative: close the stream on pause* (the first draft). Loses the start of the next sentence and needs a
  click to resume. Rejected in review.

### 2. Speech detection
Start with an energy detector on the level samples already computed for the meter: speech when RMS is above an
adaptive noise floor (20th percentile of the last 5 s plus a margin) for 150 ms. If breathing or typing keeps it
awake, switch to Silero VAD (whisper.cpp's built-in VAD or a Rust crate; see
`docs/research/chunked-transcription.md`). The detector lives in the `segment` stage so chunking can reuse it.
If `add-stop-on-silence` lands first, Silero already runs on the live audio there, and pausing uses it.
Silero runs only in the speech engine worker (`isolate-speech-engine` design 6): live detection is a job with
`mode: vad` whose replies are the speech probabilities per frame; the service never loads the model itself.

### 3. Timing
`pause_after_quiet_s`, default 3 s, 0 = off; the popup offers Off, 2, 3, 5, 8 s. 3 s is short because a pause is
now free: it only stops the clock and changes the control. To be tuned with real prompts.

### 4. What counts against the limit
The limit counts kept audio: speech plus the short quiet gaps under the threshold. `paused_total_ms` is shown in
history and analytics later so "time saved" stays honest.

### 5. Segment marks
Each pause closes a segment `{seq, start_ms, end_ms}`. In this change segments are still transcribed together at
finish, joined with a space, or with a sentence end after a pause of 8 s or more `[TO TUNE]`: never a line break,
since dictated text is always one line (`always-join-lines`). Chunked transcription can later transcribe each
closed segment at once.

### 6. Pause and stop on quiet
`add-stop-on-silence` adds an optional stop on quiet, off by default. Both read one clock, the time since the last
speech: the dictation pauses at `pause_after_quiet_s` and finishes at `stop_after_quiet_s`; a stop time at or below
the pause time stops without pausing. With stop off, nothing here changes.

### 7. The control
Paused uses the small size: a pause icon and "Speak to resume". Hover reveals × (cancel) and ■ (finish). The width
animates between expanded (recording) and small (paused) in both directions.

## Risks / Trade-offs

- [The detector pauses mid-thought] → Harmless now: no audio is lost and speaking resumes.
- [Noise keeps it from pausing] → The limit runs as before; switch to Silero VAD.
- [The person walks away] → The 10-minute pause limit ends the dictation and keeps the text.
- [Device lost while paused] → As in the base change: transcribe what was kept and deliver with note `mic_lost`.
