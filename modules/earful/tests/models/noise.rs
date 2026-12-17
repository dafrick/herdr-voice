//! Recorded noise (design 16 and 18): typing, a cough, a lip smack and a room with a fan, from public-domain and
//! CC0 recordings (`fixtures/SOURCES.md`), alone and around speech.

use earful::transcribe::{Language, Transcriber, Transcript, WhisperTranscriber, silence};
use whisper_rs::{WhisperVadContext, WhisperVadContextParams};

use crate::common::{fixture, models, request, word_error_rate, words};

const NOISES: &[&str] = &[
    "noise-keyboard.wav",
    "noise-cough.wav",
    "noise-lip-smack.wav",
    "noise-room-fan.wav",
];

/// The highest speech probability Silero gives any 32 ms frame of `audio` (at most 30 s).
fn peak_speech_probability(vad_model: &std::path::Path, audio: &[f32]) -> f32 {
    let mut params = WhisperVadContextParams::new();
    params.set_n_threads(1);
    params.set_use_gpu(false);
    let mut ctx = WhisperVadContext::new(vad_model.to_str().unwrap(), params).unwrap();
    ctx.detect_speech(audio).unwrap();
    ctx.probabilities().iter().copied().fold(0.0, f32::max)
}

#[test]
fn recorded_noise_is_no_speech() {
    let Some((tiny, vad_model)) = models() else {
        return;
    };
    let w = WhisperTranscriber::with_vad_model(vad_model.clone()).unwrap();
    let mut heard = Vec::new();
    for name in NOISES {
        let audio = fixture(name);
        let gate = silence::has_sound(&audio);
        let peak = peak_speech_probability(&vad_model, &audio);
        let result = w.transcribe(request(&tiny, audio)).unwrap();
        eprintln!("{name}: passes the gate {gate}, peak speech probability {peak:.2}: {result:?}");
        if result != Transcript::NoSpeech {
            heard.push(format!("{name}: {result:?}"));
        }
    }
    assert!(heard.is_empty(), "{heard:?}");
    assert_eq!(w.loads(), 0, "Whisper was never needed");
}

fn rms(audio: &[f32]) -> f32 {
    (audio.iter().map(|s| s * s).sum::<f32>() / audio.len() as f32).sqrt()
}

/// `noise` repeated or cut to `n` samples.
fn looped(noise: &[f32], n: usize) -> Vec<f32> {
    noise.iter().cycle().take(n).copied().collect()
}

#[test]
fn speech_is_heard_over_recorded_noise() {
    let Some((tiny, vad_model)) = models() else {
        return;
    };
    let w = WhisperTranscriber::with_vad_model(vad_model).unwrap();
    let speech = fixture("en-raven.wav");
    // Typing and the fan under the speech, at the level they were recorded at.
    for name in ["noise-keyboard.wav", "noise-room-fan.wav"] {
        let noise = looped(&fixture(name), speech.len());
        let snr = 20.0 * (rms(&speech) / rms(&noise)).log10();
        let audio: Vec<f32> = speech.iter().zip(&noise).map(|(s, n)| s + n).collect();
        let mut r = request(&tiny, audio);
        r.language = Language::Code("en".into());
        let text = words(&w.transcribe(r).unwrap());
        let wer = word_error_rate(crate::accuracy::RAVEN, &text);
        eprintln!(
            "tiny over {name} at {snr:.0} dB SNR: WER {:.1}%: {text}",
            wer * 100.0
        );
        // 25.8% over the typing and 22.6% over the fan, against 12.9% in quiet (2026-12).
        assert!(wer <= 0.40, "{name}: {text}");
    }
}

#[test]
fn noise_before_and_after_speech_is_left_out() {
    let Some((tiny, vad_model)) = models() else {
        return;
    };
    let w = WhisperTranscriber::with_vad_model(vad_model).unwrap();
    // A cough and typing before, a lip smack and the fan after: only the speech is transcribed.
    let mut audio = fixture("noise-cough.wav");
    audio.extend(fixture("noise-keyboard.wav"));
    audio.extend(fixture("speech.wav"));
    audio.extend(fixture("noise-lip-smack.wav"));
    audio.extend(fixture("noise-room-fan.wav"));
    let text = words(&w.transcribe(request(&tiny, audio)).unwrap());
    eprintln!("between noises: {text}");
    assert!(text.contains(crate::engine::FIXTURE_WORD), "{text}");
}
