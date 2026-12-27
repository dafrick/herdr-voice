//! Voice activity detection (add-voice-dictation design 18): Silero VAD, run by transcribe.cpp's Silero family (ADR
//! 0022), finds where the speech in a closed segment starts and ends. Moved from the service (isolate-speech-engine
//! design 1: finding the speech span is the worker's); the energy gate before it stays in the service.
//!
//! The engine gives one speech probability per 32 ms frame; [`speech_span`] turns them into the part of the audio to
//! transcribe, or `None` for no speech. The rule is pure, so it is tested here on synthetic probabilities; the
//! service's `tests/models/` test it with the real model.

use std::ops::Range;

use transcribe_cpp::{Backend, Model, ModelOptions, VadOptions, VadSession, VadSessionOptions};

/// Samples per VAD frame: Silero's 512-sample window, 32 ms at 16 kHz.
pub const VAD_FRAME: usize = 512;
/// A frame at or above this probability starts speech (Silero's default).
pub const SPEECH_ON: f32 = 0.5;
/// ... and speech goes on while frames stay at or above this one (Silero's `threshold - 0.15`).
pub const SPEECH_OFF: f32 = 0.35;
/// A stretch of speech must last this many frames (192 ms, a short "yes") to count; shorter ones are clicks.
pub const MIN_SPEECH_FRAMES: usize = 6;
/// Audio kept before the first speech (in samples: 1 s). Whisper needs a lead-in: with less, `tiny` misheard the
/// first words of speech in noise more often.
pub const PAD_BEFORE: usize = 16_000;
/// Audio kept after the last speech, so its trailing sounds are not cut (in samples: 500 ms).
pub const PAD_AFTER: usize = 8_000;

/// The part of `n_samples` samples to transcribe, from their VAD probabilities (one per [`VAD_FRAME`], the last
/// frame possibly short), or `None` when they hold no speech.
///
/// Speech is a run of frames at or above [`SPEECH_OFF`] that has one frame at or above [`SPEECH_ON`] and lasts at
/// least [`MIN_SPEECH_FRAMES`]. The span reaches from [`PAD_BEFORE`] before the first such run to [`PAD_AFTER`]
/// after the last one; what lies between runs, the pauses between words, is kept.
pub fn speech_span(probs: &[f32], n_samples: usize) -> Option<Range<usize>> {
    let (mut first, mut last) = (None, 0);
    let mut i = 0;
    while i < probs.len() {
        if probs[i] < SPEECH_OFF {
            i += 1;
            continue;
        }
        let (start, mut loud) = (i, false);
        while i < probs.len() && probs[i] >= SPEECH_OFF {
            loud |= probs[i] >= SPEECH_ON;
            i += 1;
        }
        if loud && i - start >= MIN_SPEECH_FRAMES {
            first.get_or_insert(start);
            last = i;
        }
    }
    let from = (first? * VAD_FRAME).saturating_sub(PAD_BEFORE);
    let to = (last * VAD_FRAME + PAD_AFTER).min(n_samples);
    (from < to).then_some(from..to)
}

/// Frames the detector reads at a time (about 30 s). Cancelling is checked between chunks.
const CHUNK_FRAMES: usize = 937;
/// Frames each chunk after the first rereads from the one before (512 ms). The engine starts the model from a fresh
/// state for each chunk; these frames' probabilities are dropped, so the state is warm again at the frames that are
/// kept, and a word across the boundary is not split.
const OVERLAP_FRAMES: usize = 16;

/// How to read `n_samples` samples in chunks of `chunk_frames` frames that overlap by `overlap_frames`: each
/// chunk's sample range and how many of its first probabilities to drop. The kept probabilities are each frame's,
/// once and in order.
fn chunk_plan(
    n_samples: usize,
    chunk_frames: usize,
    overlap_frames: usize,
) -> Vec<(Range<usize>, usize)> {
    debug_assert!(chunk_frames > overlap_frames);
    let total = n_samples.div_ceil(VAD_FRAME);
    let mut plan = Vec::new();
    let mut keep_from = 0;
    while keep_from < total {
        let skip = if plan.is_empty() {
            0
        } else {
            overlap_frames.min(keep_from)
        };
        let read_from = keep_from - skip;
        let read_to = (read_from + chunk_frames).min(total);
        plan.push((
            read_from * VAD_FRAME..(read_to * VAD_FRAME).min(n_samples),
            skip,
        ));
        keep_from = read_to;
    }
    plan
}

/// How the voice activity model is loaded: always on the CPU, and read into memory, never mapped (design 4).
pub fn model_options() -> ModelOptions {
    ModelOptions {
        backend: Backend::Cpu,
        no_mmap: true,
        ..ModelOptions::default()
    }
}

/// A loaded Silero VAD model.
pub struct Detector {
    session: VadSession,
}

impl Detector {
    /// Loads the model the engine reads at `source` (the open file the service sent, `/proc/self/fd/<n>`) on the CPU
    /// with `threads` threads (it is small: about 1 ms per second of audio on one core).
    pub fn load(source: &str, threads: i32) -> Result<Self, String> {
        let session = Model::load_with(source, &model_options())
            .and_then(|m| m.vad_session_with(&VadSessionOptions { n_threads: threads }))
            .map_err(|e| format!("not a voice activity model ({e})"))?;
        Ok(Self { session })
    }

    /// The part of `audio` (16 kHz mono) that holds speech, as [`speech_span`] decides; `Ok(None)` for no
    /// speech. Stops early with `Err(Cancelled)` when `cancelled` turns true.
    pub fn speech_span(
        &mut self,
        audio: &[f32],
        cancelled: impl Fn() -> bool,
    ) -> Result<Option<Range<usize>>, VadError> {
        let probs = self.probabilities(audio, cancelled)?;
        Ok(speech_span(&probs, audio.len()))
    }

    /// The speech probability of each [`VAD_FRAME`] of `audio`, read in overlapping chunks. Stops early with
    /// `Err(Cancelled)` when `cancelled` turns true.
    pub fn probabilities(
        &mut self,
        audio: &[f32],
        cancelled: impl Fn() -> bool,
    ) -> Result<Vec<f32>, VadError> {
        let mut probs = Vec::with_capacity(audio.len().div_ceil(VAD_FRAME));
        for (range, skip) in chunk_plan(audio.len(), CHUNK_FRAMES, OVERLAP_FRAMES) {
            if cancelled() {
                return Err(VadError::Cancelled);
            }
            // Only the probabilities are used; the worker's own rule (`speech_span`) makes the span.
            let result = self
                .session
                .run(&audio[range], &VadOptions::default())
                .map_err(|e| VadError::Failed(e.to_string()))?;
            probs.extend_from_slice(result.probs.get(skip..).unwrap_or_default());
        }
        Ok(probs)
    }
}

/// Why [`Detector::speech_span`] gave no answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VadError {
    /// The job was cancelled.
    Cancelled,
    /// The engine could not run the model.
    Failed(String),
}

#[cfg(test)]
mod tests;
