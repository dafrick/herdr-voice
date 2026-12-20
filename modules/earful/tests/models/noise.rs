//! Recorded noise (design 16 and 18): typing, a cough, a lip smack and a room with a fan, from public-domain and
//! CC0 recordings (`fixtures/SOURCES.md`), alone and around speech.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use earful::transcribe::{Language, Transcriber, Transcript, WhisperTranscriber, silence};
use whisper_rs::{WhisperVadContext, WhisperVadContextParams};

use crate::common::{
    BASE, TINY, fixture, fixtures, hiss, model, models, normalized, request, word_error_rate, words,
};
use crate::engine::{knocks, noise_bursts, typing};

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

/// What each case gave each model before the switch to transcribe-cpp, on whisper-rs (switch-to-transcribe-cpp
/// design 7): the baseline the new no-speech rule must not fall behind.
const BASELINE: &str = "no-speech-baseline.json";

/// A case of the no-speech baseline: its name, its audio, its language, and whether it holds speech.
struct Case {
    name: String,
    audio: Vec<f32>,
    language: &'static str,
    speech: bool,
}

/// Silence, the synthetic noises, the recorded noises, and each speech fixture followed by 5 s of silence or of
/// the room fan, where Whisper is known to add "Thank you." or "you".
fn no_speech_cases() -> Vec<Case> {
    let s = 16_000;
    let hum: Vec<f32> = (0..s * 3)
        .map(|i| 0.1 * (i as f32 * std::f32::consts::TAU * 50.0 / 16_000.0).sin())
        .collect();
    let noise = |name: &str, audio: Vec<f32>| Case {
        name: name.to_owned(),
        audio,
        language: "en",
        speech: false,
    };
    let mut cases = vec![
        noise("silence", vec![0.0; s * 3]),
        noise("hiss", hiss(0.01, s * 3)),
        noise("hum", hum),
        noise("noise bursts", noise_bursts(s * 4)),
        noise("typing", typing(s * 5)),
        noise("knocks", knocks(s * 3)),
    ];
    for name in NOISES {
        cases.push(noise(name.trim_end_matches(".wav"), fixture(name)));
    }
    let fan = looped(&fixture("noise-room-fan.wav"), s * 5);
    for (name, language) in [("speech", "en"), ("en-raven", "en"), ("de-erlkoenig", "de")] {
        let speech = fixture(&format!("{name}.wav"));
        for (after, tail) in [("silence", vec![0.0; s * 5]), ("the fan", fan.clone())] {
            let mut audio = speech.clone();
            audio.extend(&tail);
            cases.push(Case {
                name: format!("{name}, then 5 s of {after}"),
                audio,
                language,
                speech: true,
            });
        }
    }
    cases
}

/// A case's outcome as the baseline stores it: `{"no_speech": true}` or `{"text": "..."}`.
fn outcome(t: &Transcript) -> serde_json::Value {
    match t {
        Transcript::NoSpeech => serde_json::json!({ "no_speech": true }),
        Transcript::Text(text) => serde_json::json!({ "text": text }),
    }
}

/// Why `now` falls behind `before` for a case, or `None` when it does not: a case that was no speech must stay
/// so, a speech case keeps its words, and a noise case that gave invented text gives the same text or none.
fn regression(case: &Case, before: &serde_json::Value, now: &serde_json::Value) -> Option<String> {
    let text = |v: &serde_json::Value| v["text"].as_str().map(str::to_owned);
    match (text(before), text(now)) {
        (None, None) => None,
        (None, Some(t)) => Some(format!("was no speech, now {t:?}")),
        (Some(_), None) if !case.speech => None,
        (Some(b), Some(t)) if case.speech && normalized(&b) == normalized(&t) => None,
        (Some(b), Some(t)) if !case.speech && b == t => None,
        (Some(b), now) => Some(format!("was {b:?}, now {now:?}")),
    }
}

fn baseline_path() -> PathBuf {
    fixtures().join("..").join(BASELINE)
}

/// Each case straight to the model, past the energy gate and the voice activity model, for `tiny` and `base` on
/// the CPU, against the baseline. With `EARFUL_NO_SPEECH_BASELINE=record` it writes the baseline instead (the
/// pull request that records or improves it says so).
#[test]
fn no_speech_matches_the_baseline() {
    let (Some(tiny), Some(base)) = (model(TINY), model(BASE)) else {
        return;
    };
    let record = std::env::var("EARFUL_NO_SPEECH_BASELINE").is_ok_and(|v| v == "record");
    let baseline: serde_json::Value = if record {
        serde_json::Value::Null
    } else {
        serde_json::from_str(&std::fs::read_to_string(baseline_path()).unwrap()).unwrap()
    };
    let cases = no_speech_cases();
    let mut results: BTreeMap<String, BTreeMap<String, serde_json::Value>> = BTreeMap::new();
    let mut problems = Vec::new();
    for (file, path) in [(TINY, &tiny), (BASE, &base)] {
        let w = WhisperTranscriber::straight_to_model().unwrap();
        for case in &cases {
            let mut r = request(path, case.audio.clone());
            r.language = Language::Code(case.language.into());
            let now = outcome(&w.transcribe(r).unwrap());
            eprintln!("{file}: {}: {now}", case.name);
            if !record {
                let before = &baseline["models"][file][&case.name];
                if before.is_null() {
                    problems.push(format!("{file}: {}: not in {BASELINE}", case.name));
                } else if let Some(why) = regression(case, before, &now) {
                    problems.push(format!("{file}: {}: {why}", case.name));
                }
            }
            results
                .entry(file.to_owned())
                .or_default()
                .insert(case.name.clone(), now);
        }
        assert_eq!(
            w.vad_loads(),
            0,
            "{file}: the voice activity model was skipped"
        );
        assert_eq!(
            w.inferences(),
            cases.len() as u64,
            "{file}: every case reached the model"
        );
    }
    if record {
        write_baseline(&baseline_path(), &results);
    }
    assert!(problems.is_empty(), "{problems:#?}");
}

fn write_baseline(path: &Path, results: &BTreeMap<String, BTreeMap<String, serde_json::Value>>) {
    let doc = serde_json::json!({
        "about": "What each case of `no_speech_matches_the_baseline` (noise.rs) gave each model on whisper-rs 0.16 \
            and whisper.cpp 1.8.3, straight to the model, past the energy gate and the voice activity model, on \
            the CPU (switch-to-transcribe-cpp design 7). Recorded with EARFUL_NO_SPEECH_BASELINE=record.",
        "models": results,
    });
    std::fs::write(
        path,
        format!("{}\n", serde_json::to_string_pretty(&doc).unwrap()),
    )
    .unwrap();
}
