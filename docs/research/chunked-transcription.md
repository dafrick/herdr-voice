# Chunked transcription for Earful

Research note, 2026-12-13. Supports decision D15 in `docs/architecture.md`: change 1 transcribes the whole
recording at finish, and chunked transcription replaces the `segment` stage later.

**Question.** How should Earful split live microphone audio (16 kHz mono from cpal, a few seconds up to about
10 minutes) into chunks for whisper.cpp (through `whisper-rs`) so that:

- (a) the wait after "finish" is short,
- (b) memory holds a bounded amount of raw audio, and
- (c) accuracy does not suffer: no words cut in half, and no words duplicated or dropped where chunks join?

**Short answer.** Cut at pauses that a VAD finds. Aim for chunks of about 20–28 s and never longer than 30 s.
Cut in the middle of the pause, with no overlap. Transcribe each closed chunk right away on one worker, giving it
the previous chunk's last sentence as `initial_prompt`. Also run whisper.cpp's built-in Silero VAD on each chunk
to stop hallucinations. Entering the "paused" state is always a cut. Re-decoding methods such as LocalAgreement
and AlignAtt are built for live captions. Earful pastes only at the end, so it doesn't need them, and on a CPU it
can't afford them.

The rest of this note gives the evidence, then the recommended design with defaults (section 7).

Labels used below: **[verified]** means checked in source code or primary docs. **[measured]** means run on this
box (agentbox: Intel Xeon E3-1505M v6, 4 cores and 8 threads, Kaby Lake from 2017, no GPU used, whisper.cpp
1.8.4 from nixpkgs, `-t 4`). **[unverified]** means a secondary source, or something I could not confirm.

---

## 1. Fact that drives the design: an encoder pass costs the same for any chunk length

whisper.cpp pads every input to a 30 s mel window and runs the encoder over all 1500 frames, however short the
audio is. Audio longer than 30 s takes another encoder pass. On a CPU the encoder takes most of the time. So on a
CPU, many short chunks cost far more than a few long ones, and a 31 s chunk costs nearly twice as much as a 29 s
one.

**[measured]** whisper-cli 1.8.4, 4 threads, JFK sample (`samples/jfk.wav`, cut to 3 s and repeated to 33 s):

| model | 3 s clip total | 11 s clip total | 33 s clip total (2 encoder passes) | encoder per pass |
|---|---|---|---|---|
| tiny.en | 0.59 s | 0.79 s | 1.86 s | 0.42 s |
| base.en | 1.23 s | 1.55 s | 3.41 s | 0.95 s |
| small.en | 4.26 s | 5.14 s | 11.1 s | 3.65 s |
| large-v3-turbo q5_0 | 23.7 s | 24.8 s | 50.5 s | 23.2–24.1 s |

- On this CPU, small.en handles 11 s of speech in 5.1 s, or 0.47× real time. A 28 s chunk would land near
  0.2–0.25×. Using 8 threads instead of 4 barely helped (4.95 s against 5.14 s), because the chip has 4 physical
  cores.
- On this CPU, turbo q5_0 takes about 24 s per 30 s window, or 0.8× real time with full windows. That is too close
  to keep up during dictation. It also gives a 24 s wait at finish, however short the last chunk is. (I didn't test
  q8_0 or f16 turbo on CPU, which might be faster than q5_0 because they need less dequantisation.)
- **You can shrink the encoder** with `audio_ctx` (`-ac`). **[measured]** small.en on a 3 s clip with `-ac 256`
  took 1.07 s instead of 4.26 s, with the right text. On 11 s with `-ac 640` it took 2.68 s instead of 5.14 s. But
  base.en on 3 s with `-ac 256` printed *"and so my fellow Americans. And so my fellow Americans."*, which is a
  repetition hallucination. The models were trained only on 30 s windows, so treat `audio_ctx` as an experiment.
  It might be worth using for the final tail chunk only, and only after a WER test.

What follows from this:

1. **The wait at finish is about one chunk's processing time, as long as the worker has kept up.** That time is
   roughly one encoder pass plus decoding the tail. It hardly depends on how long the tail is, so short chunks do
   not shorten the final wait on a CPU. They only waste throughput.
2. Transcribing everything at finish costs `ceil(duration / 30 s)` encoder passes. A 10-minute dictation is 20
   passes: about 20 × 5 s ≈ 100 s with small.en on this box, or about 30 s with base.en. With chunking that becomes
   about 4–5 s or about 1.5 s. This is the main benefit.
3. Re-decoding methods such as LocalAgreement re-encode the growing buffer every 0.5–1 s. On a CPU they cost
   several encoder passes per second of speech, which is not workable here for small or larger models (section 2.2).

---

## 2. Known approaches

### 2.1 VAD-segmented chunks (pause cutting)

A VAD (voice activity detector) scores each frame. Chunks end at silences and are merged up to a target length.
Offline pipelines and Earful's dictation case both use this.

- **WhisperX "VAD Cut & Merge"** (Bain et al., Interspeech 2023) **[verified, paper]**. If an active segment is
  longer than 30 s, it is cut at the point of lowest voice activity, searched between 15 s and 30 s into the
  segment. Neighbouring segments are then merged while the total stays under τ, and τ = 30 s was best.
  Conditioning on previous text was turned off. TED-LIUM WER went from 10.52 (full audio, sequential) to 9.70
  (VAD-CM30), with a 2.7× speedup unbatched and 11.8× batched. The code (`whisperx/vads/vad.py`, `merge_chunks`)
  merges greedily up to `chunk_size=30`, with `vad_onset=0.500` and `vad_offset=0.363`.
- **faster-whisper** **[verified, source]**. `VadOptions` defaults to `threshold=0.5`, `min_silence_duration_ms=2000`,
  `speech_pad_ms=400`, `max_speech_duration_s=inf` and `min_silence_at_max_speech=98`. Its **batched** pipeline
  replaces these with `max_speech_duration_s=chunk_length (30)` and `min_silence_duration_ms=160`. It batches the
  resulting pieces of 30 s or less, without conditioning across them.
- **Silero VAD** `get_speech_timestamps` **[verified, source]**: `threshold=0.5`, `neg_threshold=threshold-0.15`
  (hysteresis), `min_speech_duration_ms=250`, `min_silence_duration_ms=100`, `speech_pad_ms=30`,
  `window_size_samples=512` (32 ms at 16 kHz). When a segment reaches `max_speech_duration_s`, it splits at the
  last silence longer than `min_silence_at_max_speech=98` ms if there is one, and otherwise cuts hard.
- **whisper.cpp built-in VAD** **[verified, source]**. Added in PR #3065 (merged 2025-05-12). The model is Silero
  (v6.2.0 since PR #3524, Nov 2025), converted to ggml (`ggml-silero-v6.2.0.bin`, 885 KB). `whisper_vad_default_params()`
  is `threshold 0.5, min_speech 250 ms, min_silence 100 ms, max_speech FLT_MAX, speech_pad 30 ms, samples_overlap 0.1 s`.
  With `params.vad = true`, `whisper_full` cuts out the silence, joins the speech, transcribes it, and maps the
  timestamps back to the original audio. There is also a standalone API (`whisper_vad_*`). PR #3677 (2026-04-17)
  added `whisper_vad_detect_speech_no_reset()` and `whisper_vad_reset_state()` for streaming, which keep the LSTM
  state between calls. **[measured]** VAD over 33 s of audio took 183 ms wall time including model load, so the cost
  is negligible. With the default 100 ms minimum silence it found 12 segments in 33 s of fluent speech. That is far
  too fine to use as chunk boundaries directly, so a merge step is needed.
- **Handy** (cjpais/Handy, an open-source Tauri/Rust dictation app) **[verified, source, Dec 2026 HEAD]** is the
  closest existing match to Earful. Its `audio_toolkit/chunking.rs`, ported from "pi-voice", cuts **live** at pauses
  and decodes each chunk "once its cut is certain, so a recording has only its last chunk left when it stops". The
  rules are: target 30 s, minimum chunk 5 s, maximum 40 s, and audio of 40 s or less is never cut. A cut goes in
  the middle of a pause. The score is `min(gap_s, 1.0) − off_target`, with a penalty of 0.05/s under 30 s and
  0.1/s over 30 s. Cuts that would leave less than 5 s after them are avoided. If there is no pause, it cuts hard at
  40 s, or halfway if that would leave less than 5 s. A cut is final only after 5 s of lookahead has been scored.
  Chunks are joined with a plain space (no space for CJK). I found no prompt carry-over or overlap. Its VAD is
  `earshot`, plus Silero thresholds for the cut plan. Its VAD constants are `VAD_PREFILL_MS=450` (pre-roll),
  `VAD_ONSET_MS=60`, offline hangover 450 ms and streaming hangover 1650 ms. Note that its 40 s maximum means a
  chunk between 30 s and 40 s takes two encoder passes in whisper.cpp.
- **VoiceInk** (macOS, GPL-3) **[verified, source]**. In local whisper.cpp mode it sends the **whole recording**
  to one `whisper_full` call at the end. Built-in VAD is optional (Silero, using the default params listed above),
  with `no_context = true`. When a prompt or vocabulary is given it sets `carry_initial_prompt = true` and
  `n_max_text_ctx = prompt_tokens + 1`. It has separate streaming providers for Parakeet (FluidAudio) and
  "TranscribeCpp".

### 2.2 Fixed windows with re-decoding (live captions)

- **whisper_streaming** (Macháček, Dabre and Bojar, IJCNLP-AACL 2023 demo, arXiv 2307.14743) **[verified, paper and
  README]**. Each time a new chunk arrives (`MinChunkSize`), the whole growing buffer is re-transcribed. **LocalAgreement-2**
  confirms the longest common prefix of two consecutive outputs. The last 200 words of confirmed text go in as the
  prompt. The buffer is trimmed at confirmed sentence or segment ends and kept to about 30 s at most (the
  `--buffer_trimming segment` default). Results with large-v2 on an NVIDIA A40, English: WER 8.5/8.1/8.0 at
  MinChunkSize 0.5/1/2 s, against 7.9 offline, with average latency 3.27/3.62/5.45 s. VAD made little difference
  for fluent original speech and helped speech with many pauses (German interpreting at 0.1 s chunks: 12.8 → 9.7
  WER). The README now calls it outdated (2025) and points to SimulStreaming.
- **SimulStreaming** (ÚFAL, MIT, IWSLT 2025) **[verified, README]**. It uses the **AlignAtt** policy: it reads
  Whisper's cross-attention and stops decoding when attention reaches the last `frame_threshold` frames of the
  buffer. It claims to be "about 5× faster" than whisper_streaming, but the README gives no benchmark detail
  **[unverified]**. It has `--audio_max_len`, `--audio_min_len`, `--init_prompt`, `--static_init_prompt` and
  `--max_context_tokens`, and optional Silero VAC with `is_final` per voiced segment. It is PyTorch only. whisper.cpp
  has no AlignAtt; I grepped the source for it and found nothing, though a fork may have it **[unverified]**.
- **whisper.cpp `stream` example** **[verified, source]**. Defaults are `--step 3000 --length 10000 --keep 200` ms,
  `-vth 0.6` and `-fth 100`, with `no_context=true`. In sliding-window mode (`--step > 0`) it re-transcribes the
  last `length` ms every `step` ms, keeps 200 ms of old audio, and with `-kc` passes the previous tokens as the
  prompt. With `--step 0` it uses a simple energy VAD and transcribes each utterance once. It is a demo with no
  dedup logic.
- **WhisperLive** (Collabora) **[verified, source]**. It keeps a rolling buffer and re-transcribes from
  `timestamp_offset` once at least 1.0 s is buffered. Every segment except the last is final. The last one becomes
  final when the same output repeats `same_output_threshold=10` times. Other settings: `no_speech_thresh=0.45`,
  `MAX_BUFFER_DURATION_S=45`, which drops the oldest 30 s, and Silero ONNX VAD. Backends are faster-whisper,
  TensorRT and OpenVINO.

**Verdict for Earful.** Re-decoding pays to keep showing new text. Earful doesn't show text while recording, so it
would pay that cost for nothing. Even on a GPU, the only gain over pause cutting is a tidier hard cut when someone
talks for 30 s without a pause. That case is rare, and section 4 handles it more cheaply.

### 2.3 Commercial dictation apps

- **Wispr Flow** runs in the cloud. Its first-party posts state a target of "full transcription and LLM formatting
  within 700 ms" of the user stopping speaking, with the LLM step under about 250 ms (Baseten case study). A
  competitor's benchmark says Flow sends audio in 100 ms packets to a streaming endpoint **[unverified]**. Its
  model stack is not public.
- **superwhisper**. Its changelog mentions fixes for long recordings and a "Scribe real-time" mode. I couldn't find
  out whether it chunks local Whisper while recording **[unverified]**.
- **MacWhisper**. I found no public details of its pipeline **[unverified]**.
- **VoiceInk and Handy**: see section 2.1. Both are open source. One decodes the whole recording at the end; the
  other uses live pause chunking.

---

## 3. Boundary rules (what the sources agree on)

| Rule | Typical values in sources | Recommendation |
|---|---|---|
| Speech/no-speech threshold | Silero 0.5 / exit 0.35 (hysteresis); WhisperX 0.5 / 0.363 | 0.5 enter, 0.35 exit |
| Silence that ends a speech region | Silero 100 ms; faster-whisper 2000 ms (160 ms batched) | 100–200 ms for *candidates*; choose among them by score (below) |
| Silence that *allows* a cut | — | ≥ 300 ms; prefer longer (score saturates at ~1 s like Handy) |
| Min chunk | Handy 5 s; whisper_streaming ≥ 1 s per update; WhisperLive 1 s | 8 s normal; any length at pause-entry or finish |
| Target / max chunk | WhisperX τ = 30 s; faster-whisper batched 30 s; Handy target 30 s, max 40 s | target 24 s, **hard max 29.5 s** (one encoder pass) |
| Where to cut | middle of the pause (Handy); lowest VAD score in [15, 30] s (WhisperX) | middle of the longest pause in [8, 29.5] s, biased toward ~24 s |
| No pause for 30 s | WhisperX: min-score frame in second half; Silero: last ≥ 98 ms gap, else hard | lowest-probability 32 ms frame in [15, 29.5] s; if it is still "speech", add overlap (section 4) |
| Padding | Silero `speech_pad_ms` 30; faster-whisper 400; Handy prefill 450 ms | nothing to add: cutting mid-pause keeps half of each gap on both sides |
| Overlap | whisper.cpp VAD `samples_overlap` 0.1 s; stream `--keep` 200 ms | none at pause cuts; 1.0 s only at forced cuts |

Stitching text:

- **Cut in the middle of a pause, so no overlap is needed.** No word crosses the cut, so there is nothing to dedup
  or drop. Join with one space (Handy does the same).
- **Prompt carry-over.** Passing the previous chunk's text as `initial_prompt` keeps capitalisation, punctuation
  style and spelling of rare names consistent across chunks. The sources disagree on whether to do this.
  whisper_streaming passes the last 200 words. WhisperX and faster-whisper batched pass nothing, and the WhisperX
  paper links conditioning on previous text to hallucination and repetition. Whisper's own long-form mode
  (`condition_on_previous_text=True` by default in openai-whisper and faster-whisper) can get stuck in repetition
  loops, which is why `hallucination_silence_threshold` and compression-ratio fallbacks exist.
  **Recommendation:** carry a short tail, about the last 1–2 sentences or 64 tokens or fewer, plus the user's
  vocabulary list, which whisper.cpp prepends. Skip the carry when the previous chunk failed a quality check
  (section 5). whisper.cpp keeps at most `n_text_ctx/2` (about 224) prompt tokens.
- **Timestamp or word dedup** is needed only when chunks overlap (forced cuts). Use token timestamps
  (`token_timestamps`, or DTW `t_dtw`) to keep words from chunk A that end before the overlap midpoint and words
  from chunk B that start after it. As a fallback, find the longest suffix of A that matches a prefix of B on
  normalised words, which is the same idea as LocalAgreement. Since late 2026 whisper.cpp corrects DTW token timing
  (PR #4170, a token start was added) and maps token times back to the original timeline when VAD is on (PR #3910).
  Those fixes are newer than whisper-rs 0.16's bundled whisper.cpp (section 6).

---

## 4. A long stretch with no pause (40 s)

People reading aloud or talking fast often leave 150–300 ms gaps between phrases. A VAD at a 100 ms minimum
silence finds them. **[measured]** the 11 s JFK clip had about 4 such gaps. A true 30 s stretch without any gap of
100 ms or more is rare, but it has to be handled:

1. At 29.5 s, take the 32 ms frame with the lowest VAD probability in the range [15 s, 29.5 s], as WhisperX does.
   If its probability is below the exit threshold (0.35), it is a real micro-pause: cut there with no overlap.
2. Otherwise, cut there anyway and **send the last 1.0 s before the cut to the next chunk as well**. Dedup at the
   join with word timestamps, falling back to suffix/prefix word matching. If both chunks give a word in the
   overlap and they disagree, keep chunk B's version, since B heard the word with context on both sides of it.
3. Never go over 30 s. Doing so doubles the encoder cost for that chunk on whisper.cpp (section 1).

---

## 5. Hallucination on short and silent chunks

Whisper writes text into silence and noise. "Thank you.", "Thanks for watching!" and "you" are the classic
outputs.

- **[measured]** On 2 s and 20 s of digital silence, tiny.en, base.en and small.en (default params) all printed
  **"you"**. On 5 s of quiet pink noise they printed `[BLANK_AUDIO]`. With `--vad` (Silero v6.2.0) all three inputs
  gave **empty output**.
- whisper.cpp's `no_speech_thold` (default 0.6) **is** implemented, in the 1.8.x source. It drops a segment only
  when `no_speech_prob > 0.6` **and** `avg_logprob < logprob_thold (−1.0)`, so a confident "you" gets through. The
  whisper-rs docstring that calls it "not implemented (as of v1.3.0)" is stale.
- Koenecke et al. 2024 ("Careless Whisper") found that about 1% of transcriptions contained invented phrases. These
  were more common for speakers with longer non-vocal stretches, and 38% of them contained harmful content.
  Barański et al. 2025 (ICASSP) list the phrases that non-speech sounds trigger ("bag of hallucinations") and
  remove them in post-processing.
- whisper.cpp warns about, and skips, input shorter than 100 ms ("consider padding the input audio with silence").
  WhisperLive skips buffers shorter than 1 s.

Mitigations, in order:

1. **Never send a chunk without speech.** Gate on VAD: a chunk needs at least **400 ms** of total speech
   (`p ≥ 0.5` frames), or it is dropped without being transcribed.
2. **Run whisper.cpp's VAD inside `whisper_full`** (`params.enable_vad(true)`) on every chunk, even though the
   chunker already ran a VAD. This removes the silences inside the chunk (pauses, breathing) that cause
   hallucinations. The cost is about 10 ms per chunk.
3. **Pad short chunks.** If a chunk is under 1.0 s, pad it with silence to 1.0 s (the VAD keeps the padding from
   causing hallucinations).
4. Keep `suppress_nst = true` and `suppress_blank = true`, and strip bracketed tokens (`[BLANK_AUDIO]`, `(music)`)
   from the output.
5. **Quality checks per chunk.** Check `no_speech_prob`, average token log-probability, and repetition (the gzip
   compression ratio above 2.4, or the same n-gram three or more times). If a chunk fails, retry once at
   temperature 0.2 without the carried prompt. whisper.cpp's fallback (`temperature_inc 0.2`, `entropy_thold 2.4`)
   already does some of this.
6. **A small blocklist for short chunks only.** If a chunk under 2 s gives only "you", "Thank you." or "Thanks for
   watching!", with low VAD speech time, drop it. Don't apply this to long chunks, where those words may really
   have been said.

---

## 6. Rust crates

| Crate | Version (crates.io, 2026-12) | What it is | Notes |
|---|---|---|---|
| `whisper-rs` | 0.16.0 (2026-03-12), repo on Codeberg | whisper.cpp bindings | Bundles **whisper.cpp 1.8.3** (submodule `2eeeba5`). Exposes the built-in VAD: `FullParams::set_vad_model_path` / `enable_vad` / VAD params, and a standalone `WhisperVadContext::{new, detect_speech, probabilities, segments_from_probabilities, segments_from_samples}` **[verified, crate source]**. It does **not** yet expose `whisper_vad_detect_speech_no_reset` / `reset_state` (whisper.cpp PR #3677, Apr 2026), so each `detect_speech` call resets the LSTM state |
| `earshot` | 2.0.0 (2026-11-28) | Pure-Rust VAD, its own 19 KiB model | 256-sample (16 ms) frames at 16 kHz, no ONNX Runtime, about 5 KiB of state per detector, MIT/Apache. The author reports AUROC 0.93/0.94 against Silero v6's 0.94/0.95 and WebRTC's 0.74/0.65, and about 100× faster than Silero (author's own benchmark **[unverified]**). Handy uses it |
| `voice_activity_detector` | 0.2.1 (2025-08) | Silero **v5** via `ort` | 512-sample frames at 16 kHz, iterator and stream APIs, `label(threshold, padding_chunks)`, MIT. Downloads ONNX Runtime by default, or `load-dynamic` |
| `silero-vad-rust` | 6.2.2 (2026-08) | Silero v6.2 with bundled ONNX | Few downloads; not evaluated |
| `ten-vad-rs` | 0.1.7 (2026-04) | TEN VAD (ONNX) | Not evaluated |
| `webrtc-vad` | 0.4.0 (**2019**) | GMM WebRTC VAD | Old, and much less accurate (see earshot's table). Not recommended |
| `ort` | 2.0.0-rc.15 | ONNX Runtime | Brings a large native library; the main packaging cost of using Silero through ONNX |

Recommendation: use **earshot** for the live frame-by-frame decisions (cut points, pause state, level meter
gating). It is pure Rust, adds nothing to Nix packaging, and is fast enough to run in the capture path. Use
**whisper.cpp's Silero** (already linked through whisper-rs) as the per-chunk gate inside `whisper_full`.
If earshot turns out too noisy on real microphones, swap in streaming Silero. Either update whisper-rs or its
`-sys` crate to whisper.cpp ≥ the version with PR #3677 (any release after April 2026, such as v1.9.x) to get
`detect_speech_no_reset`, or call `WhisperVadContext::detect_speech` on a rolling 1–2 s window every 250 ms (the
LSTM warms up quickly). The `VadScorer` trait in Earful's `segment` stage should hide which one is used.

---

## 7. Recommended design for Earful (defaults)

The `segment` stage replaces the single segment of change 1. Nothing outside the engine changes (architecture §5).

1. **Capture.** The cpal callback writes into a lock-free SPSC ring buffer (`rtrb` or `ringbuf`), with no allocation
   in the callback. A segment thread reads 16 kHz mono f32 in 16 ms (earshot) or 32 ms (Silero) frames.
2. **VAD per frame** with hysteresis: speech when `p ≥ 0.50`, back to non-speech when `p < 0.35`. Smoothing:
   **onset 60 ms** (2–4 frames) before a region counts as speech, which stops clicks from resuming a pause.
3. **The open chunk** is the only raw audio held, as f32 PCM: 29.5 s × 16 000 × 4 B ≈ **1.9 MB**. Add at most two
   closed chunks waiting in the bounded channel to the worker, for **≤ about 6 MB in total for any length of
   dictation**. Drop each chunk's audio once its text is final. Audio is still never written to disk (principle 2).
4. **Cut candidates** are the midpoints of every silence of **≥ 300 ms**. Score them like Handy:
   `min(gap_s, 1.0) − 0.05·max(0, 24 − pos_s) − 0.1·max(0, pos_s − 24)`.
5. **When to cut.** After the chunk reaches **8 s**, cut at the first candidate whose gap is **≥ 700 ms** (a clear
   sentence-level pause). Otherwise, at **24 s**, cut at the best-scoring candidate in [8 s, 24 s + lookahead].
   Otherwise, at **29.5 s**, use the forced-cut rule (section 4: the lowest-probability frame in [15, 29.5] s, plus
   1.0 s of overlap if that frame is still speech).
6. **Cut in the middle of the gap.** Each chunk keeps half of the gap's silence, so there is natural padding at both
   ends and no overlap.
7. **Pre-roll.** Keep a **1.0 s ring** of the most recent audio at all times, whether paused or not. When speech
   starts after silence, the new chunk begins with that 1.0 s, which covers VAD onset delay and soft first
   consonants (Handy uses 450 ms; 1 s is cheap at 64 KB). **Post-roll: 300 ms** of audio after the last speech frame
   stays in a chunk that closes.
8. **Paused state and chunks.** After **≥ 1.5 s** of silence the engine enters `paused` (keep this separate from
   the cut threshold; the product may want 2–3 s). Entering `paused` **always closes the open chunk** (with the
   300 ms post-roll), at any length, provided it has ≥ 400 ms of speech. While paused, silence is **not
   collected**; only the 1.0 s pre-roll ring keeps running, so the time limit and memory both stop growing. When
   speech resumes (onset rule), a new chunk opens with the pre-roll in front. Result: the worker transcribes
   everything said before a pause while the user is quiet, so finishing from `paused` costs about 0 s.
9. **Finish.** Stop capture, keep the 300 ms post-roll (or as much as was already captured), close the tail chunk,
   and wait for the worker. Expected wait ≈ one chunk's processing time (section 1): about **0.6 s for tiny.en,
   1.3 s for base.en, 4–5 s for small.en** on the 2017 4-core CPU here, and around 24 s for turbo q5_0, which is why
   turbo on a CPU like this is not a sensible default. If the tail has < 400 ms of speech, drop it.
10. **Chunk gate.** Before transcribing, require ≥ **400 ms** of VAD speech in the chunk, and pad to ≥ **1.0 s**.
11. **Transcription params per chunk.** `enable_vad(true)` with whisper.cpp defaults, except
    `min_silence_duration_ms = 300` and `speech_pad_ms = 100`; `no_context = true`; `single_segment = false`;
    `suppress_nst/blank = true`; temperature 0 with whisper.cpp's fallback; `language` fixed if configured,
    otherwise detected on the first chunk and then pinned for the rest of the session. Changing language mid-dictation
    would also break the prompt carry-over.
12. **Prompt carry-over.** `initial_prompt = vocabulary + last ≤ 64 tokens (about 1–2 sentences) of the previous
    chunk's final text`. Skip it for the chunk after one that failed the quality check (section 5, item 5).
13. **One worker, in order.** Use one Whisper state per model and process chunks one after another, in order. Order
    matters because of the prompt carry-over, and on a CPU whisper.cpp already uses every core. Use
    `n_threads = physical cores` (not hyper-threads; 8 threads gained about 4% over 4 here), or physical cores − 1
    if the audio thread underruns. Two chunks transcribed in parallel do not help on a CPU and only double memory.
14. **Backpressure.** If the queue reaches 2 closed chunks (the worker is falling behind, for example turbo on a
    CPU), keep the chunks longer, up to 29.5 s, to save encoder passes. Report `transcribing` lag in the session state
    so the UI can say "catching up". Keep a config option to fall back to whole-recording-at-finish.
15. **Joining and replacement.** Join chunk texts with one space (none between CJK characters), trim whitespace, and
    run the `replace` stage on each chunk as it finishes. Optional LLM cleanup can also run on each chunk, with the
    previous cleaned chunk as read-only context, so cleanup at finish handles only the tail.
16. **Model guidance on CPU.** Start from the measured encoder pass times (section 1). On older 4-core CPUs, use
    base.en or small.en as defaults. Use turbo only on Vulkan or newer CPUs, after a `whisper-bench` style check
    at setup: if one encoder pass is over about 6 s, steer toward a smaller model. Vulkan numbers were not measured
    here. whisper.cpp PR #3492 ("12x performance boost with integrated graphics", v1.8.3) and Phoronix report
    large iGPU gains **[unverified for our models]**.
17. **Testing.** Build a test set of 2 to 10 minute dictations with natural pauses and one no-pause read-aloud.
    Compare WER for whole-file and chunked transcription, and count words at joins (doubled or missing) by
    aligning the two outputs. Measure finish latency per model on a reference CPU, with and without Vulkan.

### Defaults at a glance

| Parameter | Default |
|---|---|
| VAD enter / exit threshold | 0.50 / 0.35 |
| Speech onset to count as speech | 60 ms |
| Cut candidate gap | ≥ 300 ms |
| Early cut gap (after min chunk) | ≥ 700 ms |
| Min chunk (normal cut) | 8 s |
| Target chunk | 24 s |
| Hard max chunk | 29.5 s (one encoder pass) |
| Forced-cut search range / overlap | [15, 29.5] s / 1.0 s, dedup by word timestamps |
| Pre-roll ring | 1.0 s |
| Post-roll | 300 ms |
| Enter `paused` after silence | 1.5 s (product setting), always closes the chunk |
| Min speech per chunk to transcribe | 400 ms |
| Pad chunks shorter than | 1.0 s |
| Prompt carry-over | ≤ 64 tokens of previous final text + vocabulary |
| Queue depth to worker | 2 closed chunks |
| Raw audio in memory | ≤ about 6 MB, independent of duration |

---

## 8. Open questions and unverified items

- Real-microphone accuracy of earshot against Silero: only the author's numbers exist.
- Whether `audio_ctx` scaled to the tail's length is safe for the finish wait. Small.en looked fine and base.en
  repeated itself; this needs a WER test before use.
- Vulkan (iGPU and dGPU) throughput for small and turbo in whisper.cpp 1.8–1.9: not measured.
- How superwhisper, MacWhisper and Wispr Flow chunk audio: not public.
- The size of the effect of prompt carry-over on WER at joins for our use: needs the test set in item 17.
- When whisper-rs will move to whisper.cpp ≥ 1.9, which brings streaming VAD state and the DTW and VAD timestamp
  fixes. The last whisper-rs release was 2026-03-12.

## Sources

Papers

- Macháček, Dabre, Bojar. *Turning Whisper into Real-Time Transcription System* (2023). https://arxiv.org/abs/2307.14743 (full text: https://arxiv.org/html/2307.14743v2)
- Bain et al. *WhisperX: Time-Accurate Speech Transcription of Long-Form Audio* (2023). https://arxiv.org/abs/2303.00747 (https://arxiv.org/html/2303.00747v2)
- Koenecke et al. *Careless Whisper: Speech-to-Text Hallucination Harms* (2024). https://arxiv.org/abs/2402.08021
- Barański et al. *Investigation of Whisper ASR Hallucinations Induced by Non-Speech Audio* (ICASSP 2025). https://arxiv.org/abs/2501.11378

Code and docs

- whisper.cpp README (VAD section, stream example): https://github.com/ggml-org/whisper.cpp
- whisper.cpp `include/whisper.h`, `src/whisper.cpp` (VAD defaults, `no_speech_thold` logic, 100 ms minimum): https://github.com/ggml-org/whisper.cpp/tree/master/src
- whisper.cpp `examples/stream/stream.cpp`: https://github.com/ggml-org/whisper.cpp/blob/master/examples/stream/stream.cpp
- whisper.cpp PRs: VAD #3065 https://github.com/ggml-org/whisper.cpp/pull/3065 · Silero v6.2.0 #3524 https://github.com/ggml-org/whisper.cpp/pull/3524 · streaming VAD state #3677 https://github.com/ggml-org/whisper.cpp/pull/3677 · VAD token time mapping #3910 https://github.com/ggml-org/whisper.cpp/pull/3910 · DTW token start #4170 https://github.com/ggml-org/whisper.cpp/pull/4170 · iGPU speedup #3492 https://github.com/ggml-org/whisper.cpp/pull/3492
- whisper.cpp v1.8.3 release notes: https://github.com/ggml-org/whisper.cpp/releases/tag/v1.8.3
- whisper-rs (Codeberg): https://codeberg.org/tazz4843/whisper-rs · crate: https://crates.io/crates/whisper-rs
- whisper_streaming: https://github.com/ufal/whisper_streaming
- SimulStreaming: https://github.com/ufal/SimulStreaming
- WhisperLive (`whisper_live/backend/base.py`): https://github.com/collabora/WhisperLive
- faster-whisper (`faster_whisper/vad.py`, `transcribe.py`): https://github.com/SYSTRAN/faster-whisper
- WhisperX (`whisperx/vads/vad.py`, `asr.py`): https://github.com/m-bain/whisperX
- Silero VAD (`src/silero_vad/utils_vad.py`): https://github.com/snakers4/silero-vad
- Handy (`src-tauri/src/audio_toolkit/chunking.rs`, `audio_toolkit/vad/mod.rs`, `managers/transcription/`): https://github.com/cjpais/Handy
- VoiceInk (`VoiceInk/Infrastructure/Providers/Transcription/Whisper/LibWhisper.swift`): https://github.com/Beingpax/VoiceInk
- earshot: https://github.com/pykeio/earshot · voice_activity_detector: https://github.com/nkeenan38/voice_activity_detector · webrtc-vad: https://github.com/kaegi/webrtc-vad · silero-vad-rust: https://github.com/sheldonix/silero-vad-rust · ten-vad-rs: https://github.com/wangfu91/ten-vad-rs · ort: https://github.com/pykeio/ort

Commercial (secondary)

- Wispr Flow, technical challenges: https://wisprflow.ai/research/technical-challenges
- Baseten / Wispr Flow case study: https://www.baseten.co/resources/customers/wispr-flow/
- superwhisper changelog: https://superwhisper.com/changelog
- Phoronix on whisper.cpp 1.8.3 iGPU gains (page returned 403 to my fetch; seen only in search snippets): https://phoronix.com/news/whisper-cpp-1.8.3-12x-perf

Measurements in this note: whisper-cli and whisper-vad-speech-segments 1.8.4 (nixpkgs) on agentbox, models
`ggml-{tiny.en,base.en,small.en,large-v3-turbo-q5_0}.bin` and `ggml-silero-v6.2.0.bin` from Hugging Face
(ggerganov/whisper.cpp, ggml-org/whisper-vad), and `samples/jfk.wav` plus sox-generated silence and pink noise.
