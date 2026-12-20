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
/// A recording needs this many sound frames (120 ms) to be worth transcribing...
pub const GATE_MIN_FRAMES: usize = 4;
/// ... at least this many of them in a row (90 ms, a syllable), so clicks, key presses and knocks, which are
/// loud for one frame at a time, are not sound.
pub const GATE_MIN_RUN: usize = 3;
/// Above this no-speech probability a segment may be silence (whisper.cpp's and OpenAI's default).
pub const NO_SPEECH_THRESHOLD: f32 = 0.6;
/// ... and is silence when its mean token log probability is also below this.
pub const LOGPROB_THRESHOLD: f32 = -1.0;

/// The energy gate: whether `audio` (16 kHz mono) has enough sound to hold speech.
///
/// Each 30 ms frame's RMS is measured after removing its DC offset. The noise floor is the 10th percentile of
/// those. A frame is sound when it is above [`GATE_RMS`] and 10 dB above the floor; speech, with its pauses
/// between words, always has such frames (also at 5 dB SNR in steady noise, where its loud syllables still stand
/// 10 dB above the noise), while silence, steady hiss, hum or fan noise has none. A recording needs
/// [`GATE_MIN_FRAMES`] sound frames, [`GATE_MIN_RUN`] of them in a row. Whisper tends to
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
    let (mut count, mut run, mut longest) = (0, 0, 0);
    for &rms in &frames {
        if rms > threshold {
            count += 1;
            run += 1;
            longest = longest.max(run);
        } else {
            run = 0;
        }
    }
    count >= GATE_MIN_FRAMES && longest >= GATE_MIN_RUN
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
        .filter(|s| keeps(s))
        .map(|s| s.text.trim())
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        Transcript::NoSpeech
    } else {
        Transcript::Text(text)
    }
}

/// Whether [`decide`] keeps `segment`: it is not likely silence and its text is not an annotation.
pub fn keeps(segment: &Segment) -> bool {
    !(segment.no_speech > NO_SPEECH_THRESHOLD && segment.avg_logprob < LOGPROB_THRESHOLD)
        && !is_annotation(&segment.text)
}

/// One segment and whether [`decide`] kept it, as the model tests record them.
#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    /// The segment as Whisper returned it.
    pub segment: Segment,
    /// Whether it is in the transcript.
    pub kept: bool,
}

/// Whether `text` is only a non-speech annotation such as `[BLANK_AUDIO]`, `(music)` or `*silence*`, or
/// punctuation.
pub fn is_annotation(text: &str) -> bool {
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

    /// A segment over all of the audio (sample offsets `0..usize::MAX`, clamped by the rule).
    fn seg(text: &str, avg_logprob: f32) -> Segment {
        Segment {
            text: text.into(),
            start: 0,
            end: usize::MAX,
            avg_logprob,
        }
    }

    /// A segment from `start_ms` to `end_ms` of the audio.
    fn at(text: &str, start_ms: usize, end_ms: usize, avg_logprob: f32) -> Segment {
        Segment {
            text: text.into(),
            start: start_ms * 16,
            end: end_ms * 16,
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
        let speech = speech();
        assert!(has_sound(&speech));
        // The same speech 20 dB quieter still passes; a tenth of a second of it does not.
        let quiet: Vec<f32> = speech.iter().map(|s| s * 0.1).collect();
        assert!(has_sound(&quiet));
        assert!(!has_sound(&speech[..1600]));
    }

    fn speech() -> Vec<f32> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/models/fixtures/speech.wav");
        let (speech, rate) = crate::audio::read_wav(&path).unwrap();
        assert_eq!(rate, SAMPLE_RATE);
        speech
    }

    /// `speech` with white noise added at `snr_db` (RMS of the speech over RMS of the noise).
    fn in_noise(speech: &[f32], snr_db: f32) -> Vec<f32> {
        let rms = crate::audio::level::rms(speech);
        let noise_rms = rms / 10f32.powf(snr_db / 20.0);
        // White noise of peak a has RMS a / sqrt(3).
        let noise = hiss(
            noise_rms * 3f32.sqrt(),
            speech.len() * 1000 / SAMPLE_RATE as usize + 1,
        );
        speech.iter().zip(noise).map(|(s, n)| s + n).collect()
    }

    #[test]
    fn gate_passes_speech_in_steady_noise() {
        // A café or a car: steady noise only 5 dB below the speech.
        let s = speech();
        for snr in [20.0, 10.0, 5.0] {
            assert!(has_sound(&in_noise(&s, snr)), "speech at {snr} dB SNR");
        }
    }

    #[test]
    fn gate_rejects_clicks_and_typing() {
        // Key presses: 5 ms clicks, a few a second, over a quiet room; a single loud knock.
        let mut typing = hiss(0.001, 5000);
        let mut seed = 3u32;
        let mut at = 1000;
        while at + 80 < typing.len() {
            for (i, x) in typing[at..at + 80].iter_mut().enumerate() {
                *x += 0.5 * (-(i as f32) / 15.0).exp() * if i % 2 == 0 { 1.0 } else { -1.0 };
            }
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            at += 1600 + (seed >> 20) as usize; // 100 to about 360 ms apart
        }
        assert!(!has_sound(&typing), "typing");
        let mut knock = vec![0.0; 16_000];
        knock[8000..8400]
            .iter_mut()
            .enumerate()
            .for_each(|(i, x)| *x = 0.8 * (-(i as f32) / 60.0).exp());
        assert!(!has_sound(&knock), "knock");
    }

    /// 1 s of silence, a quiet 400 ms word (-40 dBFS), and 1.6 s of silence.
    fn quiet_word() -> Vec<f32> {
        let mut a = vec![0.0; 16_000];
        a.extend(tone(0.014, 400));
        a.extend(vec![0.0; 25_600]);
        a
    }

    #[test]
    fn a_segment_is_dropped_only_with_no_sound_and_no_confidence() {
        // switch-to-transcribe-cpp design 7: no sound in the segment's span (widened by 200 ms) and a mean log
        // probability below -1.0 drop it; either alone does not.
        let audio = quiet_word();
        let threshold = sound_threshold(&audio);
        let keeps = |s: &Segment| keeps(s, &audio, threshold);
        assert!(
            keeps(&at(" Yes.", 1000, 1400, -0.3)),
            "a quiet confident word"
        );
        assert!(keeps(&at(" Yes.", 1000, 1400, -1.5)), "a quiet unsure word");
        assert!(
            keeps(&at(" Yes.", 2000, 2600, -0.3)),
            "confident text over a span the timestamps placed badly"
        );
        assert!(
            !keeps(&at(" Thank you.", 2000, 2600, -1.5)),
            "invented text over silence"
        );
        assert!(
            keeps(&at(" so", 1500, 1700, -1.5)),
            "the span is widened by 200 ms, so a word just before reaches it"
        );
        assert!(
            !keeps(&at(" so", 1700, 1900, -1.5)),
            "300 ms after the word"
        );
        assert!(
            !keeps(&at("[BLANK_AUDIO]", 1000, 1400, -0.1)),
            "an annotation"
        );
        // Timestamps past the end of the audio are clamped to it.
        assert!(!keeps(&at(" you", 2400, 9000, -2.0)));
        assert!(keeps(&at(" yes", 0, 9000, -2.0)));
    }

    #[test]
    fn the_threshold_is_the_whole_recordings() {
        // A span that is all speech is not measured against its own floor: a steady tone alone has no frame above
        // its own floor, but it is sound against the silence around it.
        let audio = quiet_word();
        assert!(sound_threshold(&audio) <= GATE_RMS * 1.0001);
        let tone_only = tone(0.014, 400);
        assert!(!has_sound(&tone_only));
        assert!(keeps(
            &at(" Yes.", 1000, 1400, -1.5),
            &audio,
            sound_threshold(&audio)
        ));
    }

    #[test]
    fn keeps_says_which_segments_decide_joins() {
        let audio = quiet_word();
        let threshold = sound_threshold(&audio);
        let mixed = [
            at("[BLANK_AUDIO]", 0, 900, 0.0),
            at(" Ship it.", 1000, 1400, -0.3),
            at(" you", 2200, 2800, -2.0),
            at("Yes.", 2200, 2800, -0.3),
        ];
        let kept: Vec<bool> = mixed.iter().map(|s| keeps(s, &audio, threshold)).collect();
        assert_eq!(kept, [false, true, false, true]);
        assert!(is_annotation("[BLANK_AUDIO]"));
        assert!(!is_annotation(" Ship it."));
    }

    #[test]
    fn decide_joins_speech() {
        let audio = quiet_word();
        let s = [seg(" Hello there.", -0.2), seg(" How are you?", -0.4)];
        assert_eq!(
            decide(&s, &audio, sound_threshold(&audio)),
            Transcript::Text("Hello there. How are you?".into())
        );
    }

    #[test]
    fn decide_drops_silence_and_annotations() {
        let silence = vec![0.0; 48_000];
        let threshold = sound_threshold(&silence);
        let decide = |s: &[Segment]| decide(s, &silence, threshold);
        assert_eq!(decide(&[]), Transcript::NoSpeech);
        assert_eq!(decide(&[seg(" Thank you.", -1.5)]), Transcript::NoSpeech);
        for a in ["[BLANK_AUDIO]", " (music)", "*silence*", " ...", ""] {
            assert_eq!(decide(&[seg(a, -0.1)]), Transcript::NoSpeech, "{a:?}");
        }
        // No sound but confident text stays (OpenAI's rule needs both).
        assert_eq!(
            decide(&[seg("Yes.", -0.3)]),
            Transcript::Text("Yes.".into())
        );
        let mixed = [
            seg("[BLANK_AUDIO]", 0.0),
            seg(" Ship it.", -0.3),
            seg(" you", -2.0),
        ];
        assert_eq!(decide(&mixed), Transcript::Text("Ship it.".into()));
    }
}
