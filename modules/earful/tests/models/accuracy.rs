//! What the models hear (design 16): word error rates in English and German for `tiny` and `base`, the language
//! detected, and vocabulary hints.

use earful::models::catalogue;
use earful::transcribe::{Language, Transcriber, WhisperTranscriber};

use crate::common::{BASE, TINY, fixture, model, request, word_error_rate, words};

/// The text of `en-raven.wav`: the first lines of Poe's "The Raven" (1845).
pub const RAVEN: &str = "Once upon a midnight dreary, while I pondered, weak and weary, Over many a quaint and curious \
                     volume of forgotten lore, While I nodded, nearly napping, suddenly there came a tapping";
/// The text of `de-erlkoenig.wav`: the first verse of Goethe's "Erlkönig" (1782).
pub const ERLKOENIG: &str = "Wer reitet so spät durch Nacht und Wind? Es ist der Vater mit seinem Kind; Er hat den \
                         Knaben wohl in dem Arm, Er faßt ihn sicher, er hält ihn warm.";

/// One fixture and the highest word error rate each model may have on it. Measured with 4 threads on x86-64-v3
/// (2026-12): `tiny` 12.9% in English and 41.9% in German, `base` 0% and 22.6%; the limits leave room for other
/// machines and thread counts, and fail on a model that mishears everything (a wrong language, rate or model).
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
        limits: [0.50, 0.35],
    },
];

/// A transcriber with the VAD model, and the Whisper model `name`; `None` when model tests are off.
fn transcriber(name: &str) -> Option<(WhisperTranscriber, std::path::PathBuf)> {
    let vad = model(catalogue::VAD_FILE)?;
    Some((
        WhisperTranscriber::with_vad_model(vad).unwrap(),
        model(name)?,
    ))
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

/// Vocabulary hints with `base`: a name it misspells, and a German word it mishears, come out right with the hint.
/// (`tiny` hears "Librevox" with or without the hint, and "libvox" with it.)
#[test]
fn vocabulary_hints_correct_words() {
    let Some((w, model)) = transcriber(BASE) else {
        return;
    };
    let hear = |name: &str, language: &str, vocabulary: &[&str]| {
        let mut r = request(&model, fixture(name));
        r.language = Language::Code(language.into());
        r.vocabulary = vocabulary.iter().map(|&v| v.to_owned()).collect();
        let heard = words(&w.transcribe(r).unwrap());
        eprintln!("{name} with {vocabulary:?}: {heard}");
        heard
    };
    let plain = hear("speech.wav", "en", &[]);
    assert!(!plain.contains("librivox"), "{plain}");
    let hinted = hear("speech.wav", "en", &["LibriVox"]);
    assert!(hinted.contains("librivox"), "{hinted}");
    // "er hat den knappen wohlen dem arm" without the hint.
    let plain = hear("de-erlkoenig.wav", "de", &[]);
    assert!(!plain.contains("knaben"), "{plain}");
    let hinted = hear("de-erlkoenig.wav", "de", &["Knaben"]);
    assert!(hinted.contains("knaben wohl in dem arm"), "{hinted}");
    assert!(word_error_rate(ERLKOENIG, &hinted) < word_error_rate(ERLKOENIG, &plain));
}
