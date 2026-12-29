# Design

A sketch, not a final design. The research note `docs/research/chunked-transcription.md` holds the evidence and
the defaults; this records the decisions the owner made and the questions left for when the work is scheduled. The
note was written against whisper-rs; the cuts and joins carry over to transcribe.cpp (ADR 0022), but its numbers
must be measured again.

## Context

An encoder pass costs the same for any chunk up to 30 s (research section 1), so the wait after stop is set by
how many passes are left. Whole-recording transcription leaves all of them; chunking at pauses leaves one.

## Goals / Non-Goals

**Goals:** near-zero wait after stop; text as good as whole-recording; bounded memory.

**Non-Goals:** live or partial text while speaking (the owner: "a gimmick"); re-decoding methods built for live
captions (LocalAgreement, AlignAtt), which this does not need and a CPU cannot afford.

## Decisions

### 1. Cut at pauses the voice activity model finds
The live Silero detector in the `segment` stage (from `add-dictation-pause` or `add-stop-on-silence`) marks
quiet. Every quiet stretch of 300 ms or more is a cut candidate, cut in its middle with no overlap, so each chunk
keeps natural padding. A chunk is cut after 8 s at the first gap of 700 ms or more; else at 24 s at the best
candidate; else at 29.5 s, the most a pass takes (research section 7, items 4–6). A pause in `add-dictation-pause`
always closes the chunk, so finishing from a pause costs almost nothing.

### 2. Joining across chunk borders
Chunk texts are joined with one space (none between CJK characters), then the `replace` stage runs on the whole.
Each chunk gets the vocabulary and the last sentence or two (at most 64 tokens) of the previous chunk's text as its
initial prompt, so spelling and casing carry over. The language is detected on the first chunk and then fixed for
the session.

### 3. Accuracy risks at the borders
- *A word cut in half.* Cutting only in quiet avoids it. With no quiet for 29.5 s, the forced cut takes the
  lowest-speech frame in [15, 29.5] s and, if that is still speech, overlaps 1 s and drops the doubled words by
  their timestamps (research section 4). This is the riskiest path and gets its own fixture.
- *Lost context.* A chunk does not hear the one before. The prompt carry-over (decision 2) makes up most of it;
  the test set measures what is left.
- *Invented text on short chunks.* A chunk with under 400 ms of speech is not transcribed, shorter chunks are
  padded to 1 s, and the no-speech rule of `switch-to-transcribe-cpp` runs per chunk.
- *A carried prompt repeats itself.* A chunk that fails the quality check gives the next one no carry-over.

### 4. CPU while recording
One worker, one engine state, chunks in order (the prompt carry-over needs the order). The worker is the speech
engine process (`isolate-speech-engine` design 6): the service sends the recording as it comes and a `cut` at each
pause it chose, and the worker transcribes each closed segment and replies with its segments; the service joins the
text. Transcription then runs
while the person speaks, and competes with whatever else the machine does; on the 2017 4-core CPU a base chunk
takes about 1.3 s for 24 s of speech, about 5% of a core's time on average but in bursts on every core.

- The worker uses the physical cores (not hyper-threads), and one less if the capture underruns.
- If the worker falls behind (two closed chunks waiting, for example a large model on a CPU), chunks grow up to
  29.5 s to save passes, and the wait after stop grows; the session reports it so the UI can say "catching up".
- On a GPU (Vulkan) the cost while recording is small; this is where the gain is largest for large models.
- Open: whether to lower the worker's priority while recording, and whether a large model on a slow CPU should
  fall back to whole-recording by itself.

### 5. Memory
Only the open chunk is held as raw audio (29.5 s, about 1.9 MB), plus at most two closed chunks waiting: about
6 MB for any length. A chunk's audio is dropped once its text is final. Audio is never written to disk.

### 6. Measuring "instant"
`nightly-performance` already records `stop_to_text_ms.{tiny,base}` on `speech.wav` as a trend. This change adds:

- `stop_to_text_ms.long.{tiny,base}`: a 2-minute fixture with natural pauses, chunked; the number to keep near
  one chunk's transcription, whatever the length;
- the same with `chunked` off, so the gain is visible next to it each night;
- `stop_to_text_ms.base.vulkan.long` on a machine with a GPU.

The owner sets the budget once the first nights are in; until then they are trends. Push-blocking checks stay
free of timing (`nightly-performance`); the model tests check the text, not the time.

### 7. Fallback
Config `chunked = false` transcribes the whole recording at the stop, as today. It stays for slow machines and to
compare the two.

## Risks / Trade-offs

- [Worse text at borders] → The model tests compare chunked and whole-recording word error rate on the test set,
  and count doubled or missing words at joins; chunked ships on by default only if it is no worse beyond a margin
  the owner sets.
- [The machine feels slower while recording] → One worker, physical cores only, and the fallback.
- [More code in the hot path] → The pipeline is staged (ADR 0015); the stage swap is the whole change.

## Open Questions

- The word error rate margin, and the stop-to-text budget, for the owner to set.
- Whether transcribe.cpp's built-in Silero can run on a stream, or Earful keeps its own frame loop.
