//! Recorded noise (design 16 and 18): typing, a cough, a lip smack and a room with a fan, from public-domain and
//! CC0 recordings (`fixtures/SOURCES.md`), alone and around speech.

use std::collections::BTreeMap;
use std::fs::File;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use earful::models::catalogue;
use earful::transcribe::{Language, Transcriber, Transcript, silence};
use earful::worker::WorkerTranscriber;
use earful_engine_ipc::message::{Begin, FileKey, Load, Mode, Role};
use earful_transcribe::transcribe::Stats;
use earful_transcribe::{Cancel, Engine, Outcome, Transcribe};

use crate::common::{
    BASE, TINY, cache, fixture, fixtures, hiss, model, models, request, transcriber,
    transcriber_in, word_error_rate, words,
};
use crate::engine::{knocks, noise_bursts, typing};

const NOISES: &[&str] = &[
    "noise-keyboard.wav",
    "noise-cough.wav",
    "noise-lip-smack.wav",
    "noise-room-fan.wav",
];

/// The highest speech probability Silero gives any 32 ms frame of `audio`.
fn peak_speech_probability(vad_model: &std::path::Path, audio: &[f32]) -> f32 {
    let mut detector =
        earful_transcribe::vad::Detector::load(vad_model.to_str().unwrap(), 1).unwrap();
    let probs = detector.probabilities(audio, || false).unwrap();
    probs.iter().copied().fold(0.0, f32::max)
}

#[test]
fn recorded_noise_is_no_speech() {
    let Some((tiny, vad_model)) = models() else {
        return;
    };
    let w = transcriber();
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
    // That Whisper never ran on them is earful-transcribe's `tests/model.rs`.
    assert!(w.last_segments().is_empty(), "{:?}", w.last_segments());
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
    let Some((tiny, _)) = models() else {
        return;
    };
    let w = transcriber();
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
    let Some((tiny, _)) = models() else {
        return;
    };
    let w = transcriber();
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
/// design 7): the decisions the new no-speech rule must not fall behind.
const BASELINE: &str = "no-speech-baseline.json";

/// Threads for this test: whisper's sums, and so its words, change with the thread count.
const THREADS: u32 = 4;

/// The text of `speech.wav`: LibriVox's preamble, cut at 5 s.
const PREAMBLE: &str = "This is a LibriVox recording. All LibriVox";

/// A case of the no-speech baseline: its name, its audio, its language, and for speech its reference text and
/// the highest word error rate the full pipeline may have on it, for `tiny` and for `base`.
struct Case {
    name: String,
    audio: Vec<f32>,
    language: &'static str,
    speech: Option<(&'static str, [f64; 2])>,
}

/// Silence, the synthetic noises, the recorded noises, and each speech fixture followed by 5 s of silence or of
/// the room fan, where Whisper is known to add "Thank you." or "you".
///
/// The word error rate limits: on whisper-rs with 4 threads (2026-12) the full pipeline gave, for `tiny` and
/// `base`, 28.6% and 28.6% on the preamble ("LibreVox" for "LibriVox", 2 of 7 words), 12.9% and 0% on the Raven
/// and 41.9% and 22.6% on the Erlkönig, with or without the fan after. The limits leave a few words of room: the
/// accuracy test's for the Raven (`accuracy.rs`), 50% and 30% for the Erlkönig (31 words), and 3 words for the
/// 7-word preamble.
fn no_speech_cases() -> Vec<Case> {
    let s = 16_000;
    let hum: Vec<f32> = (0..s * 3)
        .map(|i| 0.1 * (i as f32 * std::f32::consts::TAU * 50.0 / 16_000.0).sin())
        .collect();
    let noise = |name: &str, audio: Vec<f32>| Case {
        name: name.to_owned(),
        audio,
        language: "en",
        speech: None,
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
    for (name, language, text, limits) in [
        ("speech", "en", PREAMBLE, [0.43, 0.43]),
        ("en-raven", "en", crate::accuracy::RAVEN, [0.25, 0.10]),
        (
            "de-erlkoenig",
            "de",
            crate::accuracy::ERLKOENIG,
            [0.50, 0.30],
        ),
    ] {
        let speech = fixture(&format!("{name}.wav"));
        for (after, tail) in [("silence", vec![0.0; s * 5]), ("the fan", fan.clone())] {
            let mut audio = speech.clone();
            audio.extend(&tail);
            cases.push(Case {
                name: format!("{name}, then 5 s of {after}"),
                audio,
                language,
                speech: Some((text, limits)),
            });
        }
    }
    cases
}

/// What the full pipeline made of a case: the text delivered (`None`: nothing), whether Whisper gave segments,
/// and each segment with Earful's decision. (Before the worker, `reached_model` was whether Whisper ran; the
/// service now sees only what came back, and Whisper runs only on what the voice activity model calls speech.)
fn run(w: &WorkerTranscriber, model: &Path, case: &Case) -> serde_json::Value {
    let mut r = request(model, case.audio.clone());
    r.language = Language::Code(case.language.into());
    let delivered = match w.transcribe(r).unwrap() {
        Transcript::Text(t) => Some(t),
        Transcript::NoSpeech => None,
    };
    let decisions = w.last_segments();
    let segments: Vec<serde_json::Value> = decisions
        .iter()
        .map(|d| {
            serde_json::json!({
                "text": d.segment.text,
                "start_ms": d.segment.start / 16,
                "end_ms": d.segment.end / 16,
                "kept": d.kept,
            })
        })
        .collect();
    serde_json::json!({
        "delivered": delivered,
        "reached_model": !decisions.is_empty(),
        "segments": segments,
    })
}

fn key(file: &File) -> FileKey {
    let m = file.metadata().unwrap();
    FileKey {
        dev: m.dev(),
        ino: m.ino(),
        size: m.size(),
        ctime: m.ctime(),
        ctime_nsec: m.ctime_nsec(),
        mtime: m.mtime(),
        mtime_nsec: m.mtime_nsec(),
    }
}

/// The engine on its own with Whisper `model` on [`THREADS`] threads and no voice activity model: straight to the
/// model, past the gate and the voice activity model, for information.
fn straight(model: &Path) -> (Transcribe, std::sync::Arc<Stats>) {
    let mut engine = Transcribe::new(vec![]);
    let stats = engine.stats();
    let file = File::open(model).unwrap();
    let load = Load {
        role: Role::Whisper,
        file: key(&file),
        device: None,
        threads: THREADS,
    };
    engine.load(&load, file.into()).unwrap();
    (engine, stats)
}

/// What Whisper alone made of a case: the text it gave (`None`: nothing), whether it ran, and each segment, with
/// no decision.
fn run_straight(engine: &mut Transcribe, stats: &Stats, case: &Case) -> serde_json::Value {
    let before = Stats::get(&stats.inferences);
    let begin = Begin {
        job: 1,
        mode: Mode::Whole,
        language: Some(case.language.into()),
        prompt: None,
        vad: false,
    };
    let audio: Vec<i16> = case
        .audio
        .iter()
        .map(|&s| (s * f32::from(i16::MAX)).round() as i16)
        .collect();
    let pieces = match engine.run(&begin, &audio, &Cancel::new()).unwrap() {
        Outcome::Speech { pieces, .. } => pieces,
        Outcome::NoSpeech => vec![],
    };
    let text: Vec<&str> = pieces.iter().map(|p| p.text.trim()).collect();
    let text = text.join(" ");
    let segments: Vec<serde_json::Value> = pieces
        .iter()
        .map(|p| {
            serde_json::json!({
                "text": p.text,
                "start_ms": p.start / 16,
                "end_ms": p.end / 16,
            })
        })
        .collect();
    serde_json::json!({
        "delivered": (!text.is_empty()).then_some(text),
        "reached_model": Stats::get(&stats.inferences) > before,
        "segments": segments,
    })
}

/// What these checks test: the noise checks guard the pipeline as a whole (energy gate, voice activity model,
/// both no-speech rules), and after the switch the voice activity model runs on transcribe-cpp too, so they test
/// the switch; they do not single out the per-segment rule, since the gate and the voice activity model stop every
/// noise case before Whisper. That rule is tested only by the speech check that every segment is kept. On
/// whisper-rs 0.16 and whisper.cpp 1.8.3 the per-segment no-speech probability was 0.0 for every segment of these
/// cases, so the rule built on it never fired; the energy-based rule that replaced it (`silence::keeps`) must
/// keep every speech segment.
///
/// Why the full pipeline's outcome `now` falls behind the baseline's `before` for a case, if it does. Noise and
/// silence: nothing delivered where the baseline delivered nothing. Speech: the text within its word error rate
/// limit, and every segment that is not an annotation kept. The exact words are not compared.
fn regressions(
    case: &Case,
    model: usize,
    before: &serde_json::Value,
    now: &serde_json::Value,
) -> Vec<String> {
    let delivered = now["delivered"].as_str();
    let mut problems = Vec::new();
    match case.speech {
        None => {
            if before["delivered"].is_null()
                && let Some(t) = delivered
            {
                problems.push(format!("delivered nothing before, now {t:?}"));
            }
        }
        Some((reference, limits)) => {
            let wer = word_error_rate(reference, delivered.unwrap_or(""));
            if wer > limits[model] {
                problems.push(format!("WER {wer:.3} > {}: {delivered:?}", limits[model]));
            }
            for seg in now["segments"].as_array().unwrap() {
                let text = seg["text"].as_str().unwrap();
                if seg["kept"] == false && !silence::is_annotation(text) {
                    problems.push(format!("dropped the speech segment {text:?}"));
                }
            }
        }
    }
    problems
}

fn baseline_path() -> PathBuf {
    fixtures().join("..").join(BASELINE)
}

/// Each case through the full pipeline (energy gate, voice activity model, Whisper's rule, `silence::decide`)
/// and, for information, straight to the model, for `tiny` and `base` on the CPU with 4 threads. The pipeline is
/// checked against the baseline; the straight-to-model words are recorded but not compared. Whisper's temperature
/// fallback stays on, as the product uses it: decoding is greedy and deterministic at a given thread count, and
/// the fallback is too. With `EARFUL_NO_SPEECH_BASELINE=record` it writes the baseline instead (the pull request
/// that records it again says why).
#[test]
fn no_speech_matches_the_baseline() {
    let (Some(tiny), Some(base), Some(vad)) =
        (model(TINY), model(BASE), model(catalogue::VAD_FILE))
    else {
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
    assert_eq!(vad.parent(), Some(cache().as_path()));
    for (i, (file, path)) in [(TINY, &tiny), (BASE, &base)].into_iter().enumerate() {
        let pipeline = transcriber_in(&cache(), Some(THREADS));
        let (mut straight, stats) = straight(path);
        for case in &cases {
            let now = run(&pipeline, path, case);
            let info = run_straight(&mut straight, &stats, case);
            eprintln!(
                "{file}: {}: {} (straight to the model: {})",
                case.name, now["delivered"], info["delivered"]
            );
            if !record {
                let before = &baseline["models"][file][&case.name]["pipeline"];
                if before.is_null() {
                    problems.push(format!("{file}: {}: not in {BASELINE}", case.name));
                }
                for why in regressions(case, i, before, &now) {
                    problems.push(format!("{file}: {}: {why}", case.name));
                }
            }
            results.entry(file.to_owned()).or_default().insert(
                case.name.clone(),
                serde_json::json!({ "pipeline": now, "straight_to_model": info }),
            );
        }
        assert_eq!(
            Stats::get(&stats.vad_loads),
            0,
            "{file}: straight to the model skips the VAD"
        );
        assert_eq!(
            Stats::get(&stats.inferences),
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
            and whisper.cpp 1.8.3 on the CPU with 4 threads (switch-to-transcribe-cpp design 7): `pipeline` is the \
            full pipeline (energy gate, voice activity model, no-speech rule), which the test checks; \
            `straight_to_model` skips the gate and the voice activity model, for information only. Each segment \
            has Earful's decision. Recorded with EARFUL_NO_SPEECH_BASELINE=record.",
        "models": results,
    });
    std::fs::write(
        path,
        format!("{}\n", serde_json::to_string_pretty(&doc).unwrap()),
    )
    .unwrap();
}
