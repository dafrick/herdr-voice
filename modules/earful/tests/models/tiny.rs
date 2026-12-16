//! Real Whisper with the `tiny` model on a recorded speech fixture (add-voice-dictation design 16, tasks 4.2 and
//! 4.3). Needs the model, so it is skipped unless `EARFUL_MODEL_TEST=1`; then it uses `EARFUL_TINY_MODEL` or
//! `$XDG_CACHE_HOME/earful-test-models/ggml-tiny.bin`, downloading and checking it with curl and sha256sum when
//! it is missing. `just test` never sets the flag, so it never downloads anything.
//!
//! ```sh
//! EARFUL_MODEL_TEST=1 cargo test --locked --manifest-path modules/earful/Cargo.toml -p earful --test model-tiny
//! ```

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use earful::transcribe::{
    Language, Request, TranscribeError, Transcriber, Transcript, WhisperTranscriber,
};

const TINY_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin";
const TINY_SHA256: &str = "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21";

/// The tiny model, or `None` when model tests are off.
fn tiny() -> Option<PathBuf> {
    if std::env::var_os("EARFUL_MODEL_TEST").is_none_or(|v| v != "1") {
        eprintln!("skipped: set EARFUL_MODEL_TEST=1 to run the real-model tests");
        return None;
    }
    if let Some(p) = std::env::var_os("EARFUL_TINY_MODEL") {
        return Some(PathBuf::from(p));
    }
    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .expect("XDG_CACHE_HOME or HOME")
        .join("earful-test-models");
    let model = cache.join("ggml-tiny.bin");
    if !model.is_file() {
        std::fs::create_dir_all(&cache).unwrap();
        let partial = cache.join("ggml-tiny.bin.partial");
        let ok = Command::new("curl")
            .arg("-fsSL")
            .arg("-o")
            .arg(&partial)
            .arg(TINY_URL)
            .status()
            .unwrap();
        assert!(ok.success(), "download failed");
        let out = Command::new("sha256sum").arg(&partial).output().unwrap();
        let sum = String::from_utf8_lossy(&out.stdout);
        assert!(sum.starts_with(TINY_SHA256), "checksum mismatch: {sum}");
        std::fs::rename(&partial, &model).unwrap();
    }
    Some(model)
}

fn fixture(name: &str) -> Vec<f32> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/models/fixtures")
        .join(name);
    let mut r = hound::WavReader::open(&path).unwrap();
    assert_eq!(r.spec().sample_rate, 16_000);
    assert_eq!(r.spec().channels, 1);
    r.samples::<i16>()
        .map(|s| f32::from(s.unwrap()) / f32::from(i16::MAX))
        .collect()
}

fn request(model: &Path, audio: Vec<f32>) -> Request {
    Request {
        model: model.to_owned(),
        audio,
        language: Language::Code("en".into()),
        vocabulary: vec![],
    }
}

fn words(t: &Transcript) -> String {
    match t {
        Transcript::Text(t) => t.to_lowercase(),
        Transcript::NoSpeech => panic!("expected speech, got no speech"),
    }
}

#[test]
fn speech_is_transcribed_and_the_model_stays_warm() {
    let Some(model) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    w.preload(&model);
    let t0 = Instant::now();
    let first = w.transcribe(request(&model, fixture("jfk.wav"))).unwrap();
    let cold = t0.elapsed();
    let text = words(&first);
    assert!(text.contains("fellow americans"), "{text}");
    let t1 = Instant::now();
    let mut warm_request = request(&model, fixture("jfk.wav"));
    warm_request.language = Language::Auto;
    warm_request.vocabulary = vec!["Americans".into(), "with\0nul".into()];
    let second = words(&w.transcribe(warm_request).unwrap());
    eprintln!("cold {cold:?}, warm {:?}", t1.elapsed());
    assert!(second.contains("americans"), "{second}");
}

#[test]
fn silence_and_noise_are_no_speech() {
    let Some(model) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    let hiss = hiss(0.01, 16_000 * 3);
    let hum: Vec<f32> = (0..16_000 * 3)
        .map(|i| 0.1 * (i as f32 * std::f32::consts::TAU * 50.0 / 16_000.0).sin())
        .collect();
    for (name, audio) in [
        ("silence", vec![0.0; 16_000 * 3]),
        ("hiss", hiss),
        ("hum", hum),
    ] {
        assert_eq!(
            w.transcribe(request(&model, audio)).unwrap(),
            Transcript::NoSpeech,
            "{name}"
        );
    }
}

#[test]
fn speech_in_noise_is_transcribed() {
    let Some(model) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    let mut audio = hiss(0.01, 16_000);
    audio.extend(
        fixture("jfk.wav")
            .iter()
            .zip(hiss(0.01, 64_000))
            .map(|(s, n)| s + n),
    );
    audio.extend(hiss(0.01, 16_000));
    let text = words(&w.transcribe(request(&model, audio)).unwrap());
    assert!(text.contains("americans"), "{text}");
}

/// White noise of peak `amplitude`, `n` samples.
fn hiss(amplitude: f32, n: usize) -> Vec<f32> {
    let mut seed = 7u32;
    (0..n)
        .map(|_| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0) * amplitude
        })
        .collect()
}

#[test]
fn missing_and_corrupt_models_fail_to_load() {
    let Some(_) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    let speech = fixture("jfk.wav");
    let missing = PathBuf::from("/nonexistent/ggml-none.bin");
    assert!(matches!(
        w.transcribe(request(&missing, speech.clone())),
        Err(TranscribeError::Load { .. })
    ));
    let corrupt = std::env::temp_dir().join(format!("eng-corrupt-{}.bin", std::process::id()));
    std::fs::write(&corrupt, b"not a model").unwrap();
    let result = w.transcribe(request(&corrupt, speech));
    std::fs::remove_file(&corrupt).unwrap();
    assert!(
        matches!(result, Err(TranscribeError::Load { .. })),
        "{result:?}"
    );
}
