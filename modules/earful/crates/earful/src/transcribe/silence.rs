//! Silence detection (design 5, dictation-session spec "Silence produces no result"): an energy gate before
//! inference, so a silent recording never reaches the model, then a rule per segment that drops text over a part of
//! the audio with no sound (switch-to-transcribe-cpp design 7).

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
/// Above this no-speech probability the engine skips a 30 s window as silence (whisper.cpp's and OpenAI's default),
/// ...
pub const NO_SPEECH_THRESHOLD: f32 = 0.6;
/// ... when its mean token log probability is also below this.
pub const LOGPROB_THRESHOLD: f32 = -1.0;
/// Whisper's segment timestamps are approximate: a segment's span is widened by this much (200 ms) on each side
/// before it is checked for sound.
pub const SEGMENT_MARGIN: usize = SAMPLE_RATE as usize / 5;

/// The energy gate: whether `audio` (16 kHz mono) has enough sound to hold speech.
///
/// Each 30 ms frame's RMS is measured after removing its DC offset. The noise floor is the 10th percentile of
/// those. A frame is sound when it is above [`GATE_RMS`] and 10 dB above the floor; speech, with its pauses
/// between words, always has such frames (also at 5 dB SNR in steady noise, where its loud syllables still stand
/// 10 dB above the noise), while silence, steady hiss, hum or fan noise has none. A recording needs
/// [`GATE_MIN_FRAMES`] sound frames, [`GATE_MIN_RUN`] of them in a row. Whisper tends to
/// invent words ("you", "Thank you.") for such noise, and its no-speech probability does not reliably catch it.
pub fn has_sound(audio: &[f32]) -> bool {
    let frames = frame_levels(audio);
    if frames.len() < GATE_MIN_FRAMES {
        return false;
    }
    let (count, longest) = sound_frames(&frames, threshold_of(&frames));
    count >= GATE_MIN_FRAMES && longest >= GATE_MIN_RUN
}

/// The RMS of each whole [`GATE_FRAME`] of `audio`, after removing its DC offset.
fn frame_levels(audio: &[f32]) -> Vec<f32> {
    audio
        .as_chunks::<GATE_FRAME>()
        .0
        .iter()
        .map(|f| {
            let mean = f.iter().sum::<f32>() / f.len() as f32;
            (f.iter().map(|&s| (s - mean) * (s - mean)).sum::<f32>() / f.len() as f32).sqrt()
        })
        .collect()
}

/// The level above which a frame is sound: [`GATE_RMS`], or 10 dB above the 10th percentile of `frames`.
fn threshold_of(frames: &[f32]) -> f32 {
    let mut sorted = frames.to_vec();
    sorted.sort_by(f32::total_cmp);
    GATE_RMS.max(sorted.get(sorted.len() / 10).copied().unwrap_or(0.0) * GATE_ABOVE_FLOOR)
}

/// How many `frames` are above `threshold`, and the longest run of them.
fn sound_frames(frames: &[f32], threshold: f32) -> (usize, usize) {
    let (mut count, mut run, mut longest) = (0, 0, 0);
    for &rms in frames {
        if rms > threshold {
            count += 1;
            run += 1;
            longest = longest.max(run);
        } else {
            run = 0;
        }
    }
    (count, longest)
}

/// The sound threshold of the whole of `audio`, which [`keeps`] measures each segment against, so a span that is
/// all speech is not measured against its own floor: 10 dB above the recording's noise floor (its 10th percentile
/// frame), capped at the gate's -40 dBFS when the levels vary ([`FLOOR_VARIES`]) so a recording that is nearly all
/// speech keeps its softer phrases, and at least [`SEGMENT_RMS`].
pub fn sound_threshold(audio: &[f32]) -> f32 {
    let mut sorted = segment_levels(audio);
    sorted.sort_by(f32::total_cmp);
    let at = |q: usize| sorted.get(sorted.len() * q / 10).copied().unwrap_or(0.0);
    let (p10, p90) = (at(1), at(9));
    let floor = p10 * GATE_ABOVE_FLOOR;
    // Levels that vary are speech with few pauses, so the floor is capped; steady noise (a hum, a fan) is its own
    // floor and stays uncapped.
    let floor = if p90 > p10 * FLOOR_VARIES {
        floor.min(GATE_RMS * GATE_ABOVE_FLOOR)
    } else {
        floor
    };
    floor.max(SEGMENT_RMS)
}

/// The 90th percentile frame over the 10th above which a recording's levels vary (about 6 dB), as speech's do and
/// steady noise's do not.
const FLOOR_VARIES: f32 = 2.0;

/// The per-segment rule's high-pass corner (80 Hz), below the speech band.
const SEGMENT_HIGH_PASS_HZ: f32 = 80.0;

/// The RMS of each 30 ms frame of `audio` after a second-order high-pass at [`SEGMENT_HIGH_PASS_HZ`], so a slow drift
/// or a mic-handling thump is not sound against the per-segment floor, which is far below the gate's.
fn segment_levels(audio: &[f32]) -> Vec<f32> {
    let rc = 1.0 / (std::f32::consts::TAU * SEGMENT_HIGH_PASS_HZ);
    let a = rc / (rc + 1.0 / SAMPLE_RATE as f32);
    let mut filtered = audio.to_vec();
    for _ in 0..2 {
        let (mut prev_x, mut prev_y) = (filtered.first().copied().unwrap_or(0.0), 0.0f32);
        for x in &mut filtered {
            let y = a * (prev_y + *x - prev_x);
            prev_x = *x;
            prev_y = y;
            *x = y;
        }
    }
    frame_levels(&filtered)
}

/// The per-segment rule's absolute floor (about -65 dBFS). It is below the energy gate's [`GATE_RMS`], since with no
/// token probabilities a segment is dropped on no sound alone, and the gate's -50 dBFS dropped speech recorded 30 dB
/// below the fixtures (switch-to-transcribe-cpp design 7). Digital silence still has no sound.
pub const SEGMENT_RMS: f32 = 0.000_562;

/// One segment as Whisper returned it.
#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    /// The segment's text.
    pub text: String,
    /// Where it starts in the audio Whisper heard, in samples (from the engine's timestamps).
    pub start: usize,
    /// Where it ends, in samples; past the end of the audio is clamped.
    pub end: usize,
}

/// Joins the segments that hold speech into the transcript, or [`Transcript::NoSpeech`] when none do. `audio` is
/// what Whisper heard, and `threshold` the [`sound_threshold`] of the whole recording.
pub fn decide(segments: &[Segment], audio: &[f32], threshold: f32) -> Transcript {
    let text = segments
        .iter()
        .filter(|s| keeps(s, audio, threshold))
        .map(|s| s.text.trim())
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        Transcript::NoSpeech
    } else {
        Transcript::Text(text)
    }
}

/// Whether [`decide`] keeps `segment`. It is dropped when its text is only a non-speech annotation such as
/// `[BLANK_AUDIO]`, `(music)` or `*silence*`, or punctuation; and when its part of `audio`, widened by
/// [`SEGMENT_MARGIN`] on each side, has no run of [`GATE_MIN_RUN`] frames above `threshold`. OpenAI's rule also
/// asks that the text be unsure, but transcribe.cpp 0.6.0 gives no token probabilities for Whisper, so no sound
/// alone drops it (switch-to-transcribe-cpp design 7). A quiet word is still sound against the recording's
/// threshold, and the margin covers timestamps that are a little off.
pub fn keeps(segment: &Segment, audio: &[f32], threshold: f32) -> bool {
    if is_annotation(&segment.text) {
        return false;
    }
    let start = segment
        .start
        .saturating_sub(SEGMENT_MARGIN)
        .min(audio.len());
    let end = segment
        .end
        .saturating_add(SEGMENT_MARGIN)
        .clamp(start, audio.len());
    let (_, longest) = sound_frames(&segment_levels(&audio[start..end]), threshold);
    longest >= GATE_MIN_RUN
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
    fn seg(text: &str) -> Segment {
        Segment {
            text: text.into(),
            start: 0,
            end: usize::MAX,
        }
    }

    /// A segment from `start_ms` to `end_ms` of the audio.
    fn at(text: &str, start_ms: usize, end_ms: usize) -> Segment {
        Segment {
            text: text.into(),
            start: start_ms * 16,
            end: end_ms * 16,
        }
    }

    fn tone_at(hz: f32, amplitude: f32, ms: usize) -> Vec<f32> {
        (0..SAMPLE_RATE as usize * ms / 1000)
            .map(|i| amplitude * (TAU * hz * i as f32 / 16_000.0).sin())
            .collect()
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
    fn a_segment_with_no_sound_is_dropped() {
        // switch-to-transcribe-cpp design 7, as built: no sound in the segment's span (widened by 200 ms) drops
        // it, however sure the text is (transcribe.cpp 0.6.0 gives no token probabilities for Whisper).
        let audio = quiet_word();
        let threshold = sound_threshold(&audio);
        let keeps = |s: &Segment| keeps(s, &audio, threshold);
        assert!(keeps(&at(" Yes.", 1000, 1400)), "a quiet word");
        assert!(
            !keeps(&at(" Yes.", 2000, 2600)),
            "text over silence, however sure"
        );
        assert!(
            !keeps(&at(" Thank you.", 2000, 2600)),
            "invented text over silence"
        );
        assert!(
            keeps(&at(" so", 1500, 1700)),
            "the span is widened by 200 ms, so a word just before reaches it"
        );
        assert!(!keeps(&at(" so", 1700, 1900)), "300 ms after the word");
        assert!(!keeps(&at("[BLANK_AUDIO]", 1000, 1400)), "an annotation");
        // Timestamps past the end of the audio are clamped to it.
        assert!(!keeps(&at(" you", 2400, 9000)));
        assert!(keeps(&at(" yes", 0, 9000)));
    }

    #[test]
    fn a_word_quieter_than_the_gate_is_still_sound_in_a_segment() {
        // -60 dBFS: below the gate's -50 dBFS, above the per-segment floor of -65 dBFS.
        let mut audio = vec![0.0; 16_000];
        audio.extend(tone(0.001, 400));
        audio.extend(vec![0.0; 16_000]);
        let threshold = sound_threshold(&audio);
        assert_eq!(threshold, SEGMENT_RMS);
        assert!(keeps(&at(" yes", 1000, 1400), &audio, threshold));
        assert!(!keeps(&at(" you", 2000, 2400), &audio, threshold));
        let silence = vec![0.0; 48_000];
        assert!(!keeps(
            &seg(" Thank you."),
            &silence,
            sound_threshold(&silence)
        ));
    }

    #[test]
    fn a_softer_last_segment_of_continuous_speech_is_kept() {
        // Nearly all speech: the 10th percentile is a speech frame, so the floor term is capped (at the gate's
        // -40 dBFS) and a last phrase 12 dB below the rest is still sound.
        let mut audio = tone(0.1, 3000);
        audio.extend(tone(0.025, 600));
        let threshold = sound_threshold(&audio);
        assert!(threshold <= GATE_RMS * GATE_ABOVE_FLOOR, "{threshold}");
        assert!(keeps(&at(", thanks.", 3000, 3600), &audio, threshold));
    }

    #[test]
    fn steady_hum_is_not_sound_and_speech_over_steady_noise_is() {
        // Steady noise is its own floor, uncapped: a 50 Hz hum of 0.1 has no sound, so text over it is dropped.
        let hum: Vec<f32> = (0..48_000)
            .map(|i| 0.1 * (TAU * 50.0 * i as f32 / 16_000.0).sin())
            .collect();
        assert!(!keeps(&seg(" you"), &hum, sound_threshold(&hum)));
        // A steady fan-like noise (a 300 Hz tone of 0.005, about -49 dBFS) with a word 12 dB above it in the middle: the word is
        // sound, the noise around it is not.
        let mut fan = tone_at(300.0, 0.005, 3000);
        for (x, w) in fan[16_000..22_400].iter_mut().zip(tone(0.02, 400)) {
            *x += w;
        }
        // (Steady noise louder than the cap, -40 dBFS, with speech in it counts as sound: a known limit.)
        let threshold = sound_threshold(&fan);
        assert!(keeps(&at(" Yes.", 1000, 1400), &fan, threshold));
        assert!(!keeps(&at(" you", 2200, 3000), &fan, threshold));
    }

    #[test]
    fn a_fan_louder_than_the_cap_with_speech_in_it_counts_as_sound() {
        // The known limit (switch-to-transcribe-cpp design 7): a 300 Hz fan of 0.02 (about -37 dBFS) with a word
        // 12 dB above it varies, so the floor is capped at -40 dBFS, below the fan: text over the fan alone is kept.
        // Only the voice activity model's trimming keeps such text out.
        let mut fan = tone_at(300.0, 0.02, 3000);
        for (x, w) in fan[16_000..22_400].iter_mut().zip(tone(0.08, 400)) {
            *x += w;
        }
        let threshold = sound_threshold(&fan);
        assert_eq!(threshold, GATE_RMS * GATE_ABOVE_FLOOR);
        assert!(keeps(&at(" Yes.", 1000, 1400), &fan, threshold));
        assert!(keeps(&at(" you", 2200, 3000), &fan, threshold), "the limit");
    }

    #[test]
    fn slow_drift_and_thumps_are_not_sound() {
        // Over silence: a slow DC drift (0 to 0.3 in 2 s) and a mic-handling thump (a 200 ms half-sine of 0.2)
        // hold no speech band energy, so invented text over them is dropped.
        let drift: Vec<f32> = (0..32_000).map(|i| 0.3 * i as f32 / 32_000.0).collect();
        assert!(!keeps(&seg(" Thank you."), &drift, sound_threshold(&drift)));
        let mut thump = vec![0.0; 16_000];
        thump.extend((0..3_200).map(|i| 0.2 * (std::f32::consts::PI * i as f32 / 3_200.0).sin()));
        thump.extend(vec![0.0; 16_000]);
        assert!(!keeps(&seg(" Thank you."), &thump, sound_threshold(&thump)));
        // Speech riding on the drift is still sound.
        // A quiet word riding on the drift, half way through, is still sound.
        let mut word = vec![0.0; 16_000];
        word.extend(tone(0.003, 400));
        word.resize(32_000, 0.0);
        let on_drift: Vec<f32> = drift.iter().zip(word).map(|(d, w)| d + w).collect();
        assert!(keeps(
            &at(" Yes.", 1000, 1400),
            &on_drift,
            sound_threshold(&on_drift)
        ));
    }

    #[test]
    fn the_threshold_is_the_whole_recordings() {
        // A span that is all speech is not measured against its own floor: a steady tone alone has no frame above
        // its own floor, but it is sound against the silence around it.
        let audio = quiet_word();
        assert!(sound_threshold(&audio) <= GATE_RMS);
        let tone_only = tone(0.014, 400);
        assert!(!has_sound(&tone_only));
        assert!(keeps(
            &at(" Yes.", 1000, 1400),
            &audio,
            sound_threshold(&audio)
        ));
    }

    #[test]
    fn keeps_says_which_segments_decide_joins() {
        let audio = quiet_word();
        let threshold = sound_threshold(&audio);
        let mixed = [
            at("[BLANK_AUDIO]", 0, 900),
            at(" Ship it.", 1000, 1400),
            at(" you", 2200, 2800),
            at("Yes.", 2200, 2800),
        ];
        let kept: Vec<bool> = mixed.iter().map(|s| keeps(s, &audio, threshold)).collect();
        assert_eq!(kept, [false, true, false, false]);
        assert!(is_annotation("[BLANK_AUDIO]"));
        assert!(!is_annotation(" Ship it."));
    }

    #[test]
    fn decide_joins_speech() {
        let audio = quiet_word();
        let s = [seg(" Hello there."), seg(" How are you?")];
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
        assert_eq!(decide(&[seg(" Thank you.")]), Transcript::NoSpeech);
        for a in ["[BLANK_AUDIO]", " (music)", "*silence*", " ...", ""] {
            assert_eq!(decide(&[seg(a)]), Transcript::NoSpeech, "{a:?}");
        }
        // No sound drops confident text too.
        assert_eq!(decide(&[seg("Yes.")]), Transcript::NoSpeech);
        let audio = quiet_word();
        let mixed = [
            at("[BLANK_AUDIO]", 0, 900),
            at(" Ship it.", 1000, 1400),
            at(" you", 2200, 2800),
        ];
        assert_eq!(
            super::decide(&mixed, &audio, sound_threshold(&audio)),
            Transcript::Text("Ship it.".into())
        );
    }
}
