//! What the models hear (design 16): word error rates in English and German for `tiny` and `base`, the language
//! detected, and vocabulary hints.

use earful::models::catalogue;
use earful::transcribe::{Language, Transcriber, Transcript};
use earful::worker::WorkerTranscriber;

use crate::common::{BASE, TINY, fixture, model, request, word_error_rate, words};

/// The text of `en-raven.wav`: the first lines of Poe's "The Raven" (1845).
pub const RAVEN: &str = "Once upon a midnight dreary, while I pondered, weak and weary, Over many a quaint and curious \
                     volume of forgotten lore, While I nodded, nearly napping, suddenly there came a tapping";
/// The text of `de-erlkoenig.wav`: the first verse of Goethe's "Erlkönig" (1782).
pub const ERLKOENIG: &str = "Wer reitet so spät durch Nacht und Wind? Es ist der Vater mit seinem Kind; Er hat den \
                         Knaben wohl in dem Arm, Er faßt ihn sicher, er hält ihn warm.";

/// One fixture and the highest word error rate each model may have on it. Measured with 4 threads on x86-64-v3
/// (2026-12): `tiny` 12.9% in English and 41.9% in German, `base` 0% and 22.6%, of 31 words each. The limits leave
/// a few words of room for other machines and thread counts (whisper's sums change with the thread count), and
/// fail on a model that mishears everything (a wrong language, rate or model).
struct Case {
    fixture: &'static str,
    language: &'static str,
    text: &'static str,
    /// The limit for `tiny` and for `base`.
    limits: [f64; 2],
}

const CASES: &[Case] = &[
    Case {
        fixture: "en-raven.wav",
        language: "en",
        text: RAVEN,
        limits: [0.25, 0.10],
    },
    Case {
        fixture: "de-erlkoenig.wav",
        language: "de",
        text: ERLKOENIG,
        limits: [0.60, 0.35],
    },
];

/// The service's transcriber over the release worker, and the Whisper model `name`, with the VAD model next to it;
/// `None` when model tests are off.
fn transcriber(name: &str) -> Option<(WorkerTranscriber, std::path::PathBuf)> {
    model(catalogue::VAD_FILE)?;
    Some((crate::common::transcriber(), model(name)?))
}

#[test]
fn word_error_rates_stay_within_their_limits() {
    let mut over = Vec::new();
    for (i, name) in [TINY, BASE].into_iter().enumerate() {
        let Some((w, model)) = transcriber(name) else {
            return;
        };
        for case in CASES {
            let mut r = request(&model, fixture(case.fixture));
            r.language = Language::Code(case.language.into());
            let started = std::time::Instant::now();
            let heard = words(&w.transcribe(r).unwrap());
            let took = started.elapsed();
            let wer = word_error_rate(case.text, &heard);
            eprintln!(
                "{name} {}: WER {:.1}% in {took:.2?}: {heard}",
                case.fixture,
                wer * 100.0
            );
            if wer > case.limits[i] {
                over.push(format!(
                    "{name} {}: {:.3} > {}",
                    case.fixture, wer, case.limits[i]
                ));
            }
        }
    }
    assert!(over.is_empty(), "{over:?}");
}

#[test]
fn the_language_is_detected() {
    let Some((w, model)) = transcriber(BASE) else {
        return;
    };
    for case in CASES {
        let mut r = request(&model, fixture(case.fixture));
        r.language = Language::Auto;
        let heard = words(&w.transcribe(r).unwrap());
        let wer = word_error_rate(case.text, &heard);
        eprintln!(
            "base {} detected: WER {:.1}%: {heard}",
            case.fixture,
            wer * 100.0
        );
        assert!(wer <= case.limits[1], "{}: {heard}", case.fixture);
    }
}

/// Vocabulary hints with `base`: a name and a German word come out as hinted. Without the hint, `base` spelled
/// them "Librevox" and "knappen" when this was written, but what it gets wrong is not asserted. (`tiny` writes
/// "libvox" even with the hint.)
#[test]
fn vocabulary_hints_spell_words() {
    let Some((w, model)) = transcriber(BASE) else {
        return;
    };
    for (name, language, hint) in [
        ("speech.wav", "en", "LibriVox"),
        ("de-erlkoenig.wav", "de", "Knaben"),
    ] {
        let mut r = request(&model, fixture(name));
        r.language = Language::Code(language.into());
        r.vocabulary = vec![hint.into()];
        let heard = words(&w.transcribe(r).unwrap());
        eprintln!("{name} with {hint:?}: {heard}");
        assert!(heard.contains(&hint.to_lowercase()), "{name}: {heard}");
    }
}

/// Quiet speech is still heard (switch-to-transcribe-cpp design 7): the per-segment rule drops a segment on "no
/// sound" alone, since transcribe.cpp gives no token probabilities for Whisper, so a softly spoken recording must
/// not lose words to it. Each fixture is played 20, 25 and 30 dB quieter, with the same limits as at full level.
#[test]
fn quiet_speech_stays_within_the_limits() {
    let mut over = Vec::new();
    for (i, name) in [TINY, BASE].into_iter().enumerate() {
        let Some((w, model)) = transcriber(name) else {
            return;
        };
        for case in CASES {
            for db in [20.0f32, 25.0, 30.0] {
                let gain = 10f32.powf(-db / 20.0);
                let audio = fixture(case.fixture).iter().map(|s| s * gain).collect();
                let mut r = request(&model, audio);
                r.language = Language::Code(case.language.into());
                // No speech counts as every word missed, so each level is reported.
                let heard = match w.transcribe(r).unwrap() {
                    Transcript::Text(t) => t.to_lowercase(),
                    Transcript::NoSpeech => String::new(),
                };
                let wer = word_error_rate(case.text, &heard);
                eprintln!(
                    "{name} {} at -{db} dB: WER {:.1}%: {heard}",
                    case.fixture,
                    wer * 100.0
                );
                if wer > case.limits[i] {
                    over.push(format!(
                        "{name} {} at -{db} dB: {wer:.3} > {}",
                        case.fixture, case.limits[i]
                    ));
                }
            }
        }
    }
    assert!(over.is_empty(), "{over:?}");
}
