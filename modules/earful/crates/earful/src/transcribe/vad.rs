//! Voice activity detection (design 18): Silero VAD, run by whisper.cpp's own VAD (ADR 0014), decides whether a
//! recording that passed the energy gate holds speech, and where it starts and ends.
//!
//! whisper.cpp gives one speech probability per 32 ms frame; [`speech_span`] turns them into the part of the
//! recording to transcribe, or `None` for no speech. The rule is pure, so it is tested here on synthetic
//! probabilities; `tests/models/` tests it with the real model.

use std::ops::Range;

/// The Silero VAD model, ggml conversion for whisper.cpp (`ggml-org/whisper-vad` on Hugging Face). MIT licence
/// (snakers4/silero-vad), 885 kB. It lives in the folder of the Whisper model it is used with.
///
/// Follow-up: move this into the model catalogue (`models::catalogue`) once that lands, so the installer
/// downloads it with the first Whisper model.
pub const VAD_MODEL_FILE: &str = "ggml-silero-v6.2.0.bin";
/// Where [`VAD_MODEL_FILE`] is downloaded from, pinned to the repo's commit so the URL always names the same bytes.
pub const VAD_MODEL_URL: &str = "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin";
/// Its SHA-256 (the Git LFS object id Hugging Face reports; downloaded and hashed 2026-12-16).
pub const VAD_MODEL_SHA256: &str =
    "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987";
/// Its size in bytes.
pub const VAD_MODEL_SIZE: u64 = 885_098;

/// Samples per VAD frame: Silero's 512-sample window, 32 ms at 16 kHz.
pub const VAD_FRAME: usize = 512;
/// A frame at or above this probability starts speech (Silero's default).
pub const SPEECH_ON: f32 = 0.5;
/// ... and speech goes on while frames stay at or above this one (Silero's `threshold - 0.15`).
pub const SPEECH_OFF: f32 = 0.35;
/// A stretch of speech must last this many frames (192 ms, a short "yes") to count; shorter ones are clicks.
pub const MIN_SPEECH_FRAMES: usize = 6;
/// Audio kept before the first speech, so its onset is not cut (in samples: 200 ms).
pub const PAD_BEFORE: usize = 3_200;
/// Audio kept after the last speech, so its trailing sounds are not cut (in samples: 300 ms).
pub const PAD_AFTER: usize = 4_800;

/// The part of a recording of `n_samples` samples to transcribe, from its VAD probabilities (one per
/// [`VAD_FRAME`], the last frame possibly short), or `None` when it holds no speech.
///
/// Speech is a run of frames at or above [`SPEECH_OFF`] that has one frame at or above [`SPEECH_ON`] and lasts at
/// least [`MIN_SPEECH_FRAMES`]. The span reaches from [`PAD_BEFORE`] before the first such run to [`PAD_AFTER`]
/// after the last one; what lies between runs, the pauses between words, is kept.
pub fn speech_span(probs: &[f32], n_samples: usize) -> Option<Range<usize>> {
    let _ = probs;
    let _ = n_samples;
    todo!("speech_span")
}

#[cfg(any())]
fn rest(
    probs: &[f32],
    n_samples: usize,
    first: Option<usize>,
    last: usize,
) -> Option<Range<usize>> {
    let first = first?;
    let from = (first * VAD_FRAME).saturating_sub(PAD_BEFORE);
    let to = (last * VAD_FRAME + PAD_AFTER).min(n_samples);
    (from < to).then_some(from..to)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Probabilities from a pattern: one character per frame, `0`–`9` meaning 0.0–0.9 and `X` 1.0.
    fn probs(pattern: &str) -> Vec<f32> {
        pattern
            .chars()
            .map(|c| match c {
                'X' => 1.0,
                d => d.to_digit(10).unwrap() as f32 / 10.0,
            })
            .collect()
    }

    fn span(pattern: &str) -> Option<Range<usize>> {
        let p = probs(pattern);
        speech_span(&p, p.len() * VAD_FRAME)
    }

    #[test]
    fn no_frames_or_quiet_frames_are_no_speech() {
        assert_eq!(speech_span(&[], 0), None);
        assert_eq!(span("0000000000"), None);
        // Noise that worries the detector but never reaches the start threshold (hiss, hum, typing).
        assert_eq!(span("0123432101234321034443"), None);
    }

    #[test]
    fn short_blips_are_no_speech() {
        // A knock or a click: confident, but shorter than a syllable.
        assert_eq!(span("00000XXXXX00000"), None);
        assert_eq!(span("00X00X00X00X00XX0XXX0"), None);
    }

    #[test]
    fn a_word_is_speech_with_padding() {
        // Six frames from frame 20: 192 ms, a short "yes".
        let p = probs(&format!("{}XXXXXX{}", "0".repeat(20), "0".repeat(30)));
        let n = p.len() * VAD_FRAME;
        assert_eq!(
            speech_span(&p, n),
            Some(20 * VAD_FRAME - PAD_BEFORE..26 * VAD_FRAME + PAD_AFTER)
        );
    }

    #[test]
    fn speech_continues_through_the_lower_threshold() {
        // One loud frame starts it; frames at 0.4 carry it to six frames long.
        assert_eq!(
            span(&format!("{}44X444{}", "0".repeat(10), "0".repeat(20))),
            Some(10 * VAD_FRAME - PAD_BEFORE..16 * VAD_FRAME + PAD_AFTER)
        );
        // Without a frame at 0.5 the same run is not speech.
        assert_eq!(
            span(&format!("{}444444444{}", "0".repeat(10), "0".repeat(20))),
            None
        );
    }

    #[test]
    fn the_span_covers_every_word_and_the_pauses_between() {
        let pattern = format!(
            "{}XXXXXXXX{}XXXXXXX{}XX{}",
            "0".repeat(40),
            "0".repeat(25),
            "0".repeat(30),
            "0".repeat(40)
        );
        // Words at frames 40..48 and 73..80; the two-frame blip at 110 is not speech and is cut away.
        assert_eq!(
            span(&pattern),
            Some(40 * VAD_FRAME - PAD_BEFORE..80 * VAD_FRAME + PAD_AFTER)
        );
    }

    #[test]
    fn padding_stops_at_the_recording_edges() {
        assert_eq!(span("XXXXXXXX"), Some(0..8 * VAD_FRAME));
        // The last frame may be short: the span never passes the last sample.
        let p = probs("00XXXXXXXX");
        assert_eq!(
            speech_span(&p, 9 * VAD_FRAME + 100),
            Some(0..9 * VAD_FRAME + 100)
        );
    }
}
