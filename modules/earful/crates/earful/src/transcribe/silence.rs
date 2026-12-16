//! Silence detection (design 5, dictation-session spec "Silence produces no result"): an energy gate before
//! inference, so a silent recording never reaches the model, then Whisper's no-speech probability per segment.

use super::Transcript;
use crate::audio::SAMPLE_RATE;

/// Energy gate frame: 30 ms at 16 kHz.
pub const GATE_FRAME: usize = SAMPLE_RATE as usize * 30 / 1000;
/// A frame counts as sound above this RMS (about -50 dBFS, above a quiet room's noise on a laptop microphone).
pub const GATE_RMS: f32 = 0.003_16;
/// ... and only when it is this much louder than the recording's noise floor (10 dB).
pub const GATE_ABOVE_FLOOR: f32 = 3.16;
/// A recording needs this many sound frames (120 ms) to be worth transcribing.
pub const GATE_MIN_FRAMES: usize = 4;
/// Above this no-speech probability a segment may be silence (whisper.cpp's and OpenAI's default).
pub const NO_SPEECH_THRESHOLD: f32 = 0.6;
/// ... and is silence when its mean token log probability is also below this.
pub const LOGPROB_THRESHOLD: f32 = -1.0;

/// The energy gate: whether `audio` (16 kHz mono) has enough sound to hold speech.
///
/// Each 30 ms frame's RMS is measured after removing its DC offset. The noise floor is the 10th percentile of
/// those. A frame is sound when it is above [`GATE_RMS`] and 10 dB above the floor; speech, with its pauses
/// between words, always has such frames, while silence, steady hiss, hum or fan noise has none. Whisper tends to
/// invent words ("you", "Thank you.") for such noise, and its no-speech probability does not reliably catch it.
pub fn has_sound(audio: &[f32]) -> bool {
    let frames: Vec<f32> = audio
        .as_chunks::<GATE_FRAME>()
        .0
        .iter()
        .map(|f| {
            let mean = f.iter().sum::<f32>() / f.len() as f32;
            (f.iter().map(|&s| (s - mean) * (s - mean)).sum::<f32>() / f.len() as f32).sqrt()
        })
        .collect();
    if frames.len() < GATE_MIN_FRAMES {
        return false;
    }
    let mut sorted = frames.clone();
    sorted.sort_by(f32::total_cmp);
    let threshold = GATE_RMS.max(sorted[sorted.len() / 10] * GATE_ABOVE_FLOOR);
    frames.iter().filter(|&&rms| rms > threshold).count() >= GATE_MIN_FRAMES
}

/// One segment as Whisper returned it.
#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    /// The segment's text.
    pub text: String,
    /// Whisper's probability that the segment holds no speech.
    pub no_speech: f32,
    /// The mean log probability of its text tokens (0 when it has none).
    pub avg_logprob: f32,
}

/// Joins the segments that hold speech into the transcript, or [`Transcript::NoSpeech`] when none do.
///
/// A segment is dropped when it is likely silence (no-speech probability above [`NO_SPEECH_THRESHOLD`] and mean
/// log probability below [`LOGPROB_THRESHOLD`], the rule whisper.cpp also applies per window) or when its text is
/// only a non-speech annotation such as `[BLANK_AUDIO]`, `(music)` or `*silence*`, or punctuation.
pub fn decide(segments: &[Segment]) -> Transcript {
    let text = segments
        .iter()
        .filter(|s| !(s.no_speech > NO_SPEECH_THRESHOLD && s.avg_logprob < LOGPROB_THRESHOLD))
        .map(|s| s.text.trim())
        .filter(|t| !is_annotation(t))
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        Transcript::NoSpeech
    } else {
        Transcript::Text(text)
    }
}

fn is_annotation(text: &str) -> bool {
    let t = text.trim();
    let wrapped = |open: char, close: char| t.starts_with(open) && t.ends_with(close);
    t.chars().all(|c| !c.is_alphanumeric())
        || wrapped('[', ']')
        || wrapped('(', ')')
        || wrapped('*', '*')
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    fn seg(text: &str, no_speech: f32, avg_logprob: f32) -> Segment {
        Segment {
            text: text.into(),
            no_speech,
            avg_logprob,
        }
    }

    fn tone(amplitude: f32, ms: usize) -> Vec<f32> {
        (0..SAMPLE_RATE as usize * ms / 1000)
            .map(|i| amplitude * (TAU * 220.0 * i as f32 / 16_000.0).sin())
            .collect()
    }

    #[test]
    fn gate_rejects_silence_noise_and_offset() {
        assert!(!has_sound(&[]));
        assert!(!has_sound(&vec![0.0; 16_000 * 5]));
        // Room noise at about -60 dBFS.
        assert!(!has_sound(&tone(0.0014, 5000)));
        // A constant DC offset is no sound.
        assert!(!has_sound(&vec![0.2; 16_000]));
        // A click shorter than 120 ms.
        let mut a = vec![0.0; 16_000];
        a.splice(0..1000, tone(0.5, 60));
        assert!(!has_sound(&a));
    }

    #[test]
    fn gate_passes_quiet_speech_levels() {
        // -40 dBFS for 150 ms within silence.
        let mut a = vec![0.0; 16_000];
        a.extend(tone(0.014, 150));
        a.extend(vec![0.0; 16_000]);
        assert!(has_sound(&a));
    }

    #[test]
    fn gate_rejects_steady_noise() {
        // A steady tone or hum, however loud, has no frames above its own floor.
        assert!(!has_sound(&tone(0.3, 2000)));
        assert!(!has_sound(&hiss(0.01, 3000)));
        // Speech-like bursts over the same hiss pass.
        let mut a = hiss(0.01, 3000);
        for (i, s) in tone(0.2, 3000).into_iter().enumerate() {
            if (i / 2400) % 2 == 1 {
                a[i] += s;
            }
        }
        assert!(has_sound(&a));
    }

    /// White noise of peak `amplitude`.
    fn hiss(amplitude: f32, ms: usize) -> Vec<f32> {
        let mut seed = 1u32;
        (0..SAMPLE_RATE as usize * ms / 1000)
            .map(|_| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                ((seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0) * amplitude
            })
            .collect()
    }

    #[test]
    fn gate_on_the_speech_fixture() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/models/fixtures/jfk.wav");
        let (speech, rate) = crate::audio::read_wav(&path).unwrap();
        assert_eq!(rate, SAMPLE_RATE);
        assert!(has_sound(&speech));
        // The same speech far quieter (-30 dB) still passes; a tenth of a second of it does not.
        let quiet: Vec<f32> = speech.iter().map(|s| s * 0.03).collect();
        assert!(has_sound(&quiet));
        assert!(!has_sound(&speech[..1600]));
    }

    #[test]
    fn decide_joins_speech() {
        let s = [
            seg(" Hello there.", 0.01, -0.2),
            seg(" How are you?", 0.1, -0.4),
        ];
        assert_eq!(
            decide(&s),
            Transcript::Text("Hello there. How are you?".into())
        );
    }

    #[test]
    fn decide_drops_silence_and_annotations() {
        assert_eq!(decide(&[]), Transcript::NoSpeech);
        assert_eq!(
            decide(&[seg(" Thank you.", 0.9, -1.5)]),
            Transcript::NoSpeech
        );
        for a in ["[BLANK_AUDIO]", " (music)", "*silence*", " ...", ""] {
            assert_eq!(decide(&[seg(a, 0.0, -0.1)]), Transcript::NoSpeech, "{a:?}");
        }
        // Likely-silent probability but confident text stays (OpenAI's rule needs both).
        assert_eq!(
            decide(&[seg("Yes.", 0.7, -0.3)]),
            Transcript::Text("Yes.".into())
        );
        let mixed = [
            seg("[BLANK_AUDIO]", 0.0, 0.0),
            seg(" Ship it.", 0.2, -0.3),
            seg(" you", 0.95, -2.0),
        ];
        assert_eq!(decide(&mixed), Transcript::Text("Ship it.".into()));
    }
}
