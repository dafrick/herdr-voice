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
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use earful::transcribe::{
    CancelToken, Language, Request, TranscribeError, Transcriber, Transcript, WhisperTranscriber,
    silence,
};

const TINY_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin";
const TINY_SHA256: &str = "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21";
/// A word the fixture's transcript must contain: it is LibriVox's preamble, "This is a LibriVox recording. All
/// LibriVox recordings are in the public domain" (tiny hears "Librevox" or "lip-a-box", but always "recording").
const FIXTURE_WORD: &str = "recording";

/// The tiny model, or `None` when model tests are off. Tests run in parallel; the download happens once per
/// process, into a file only this process writes, which is renamed into place when its checksum matches.
fn tiny() -> Option<PathBuf> {
    if std::env::var_os("EARFUL_MODEL_TEST").is_none_or(|v| v != "1") {
        eprintln!("skipped: set EARFUL_MODEL_TEST=1 to run the real-model tests");
        return None;
    }
    static MODEL: OnceLock<PathBuf> = OnceLock::new();
    Some(MODEL.get_or_init(fetch).clone())
}

fn fetch() -> PathBuf {
    if let Some(p) = std::env::var_os("EARFUL_TINY_MODEL") {
        return PathBuf::from(p);
    }
    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .expect("XDG_CACHE_HOME or HOME")
        .join("earful-test-models");
    let model = cache.join("ggml-tiny.bin");
    if model.is_file() {
        return model;
    }
    std::fs::create_dir_all(&cache).unwrap();
    // Another process may download at the same time: each writes its own file, and a rename is atomic.
    let partial = cache.join(format!("ggml-tiny.bin.partial-{}", std::process::id()));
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
    if !sum.starts_with(TINY_SHA256) {
        let _ = std::fs::remove_file(&partial);
        panic!("checksum mismatch: {sum}");
    }
    std::fs::rename(&partial, &model).unwrap();
    model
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
        cancel: CancelToken::new(),
    }
}

fn words(t: &Transcript) -> String {
    match t {
        Transcript::Text(t) => t.to_lowercase(),
        Transcript::NoSpeech => panic!("expected speech, got no speech"),
    }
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
fn speech_is_transcribed_and_the_model_stays_warm() {
    let Some(model) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    w.preload(&model);
    let first = words(
        &w.transcribe(request(&model, fixture("speech.wav")))
            .unwrap(),
    );
    eprintln!("transcript: {first}");
    assert!(first.contains(FIXTURE_WORD), "{first}");
    let mut again = request(&model, fixture("speech.wav"));
    again.language = Language::Auto;
    again.vocabulary = vec!["LibriVox".into(), "with\0nul".into()];
    let second = words(&w.transcribe(again).unwrap());
    assert!(second.contains(FIXTURE_WORD), "{second}");
    // Preload and two requests: one load, the model stayed warm.
    assert_eq!(w.loads(), 1);
}

#[test]
fn silence_and_noise_are_no_speech() {
    let Some(model) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    let hum: Vec<f32> = (0..16_000 * 3)
        .map(|i| 0.1 * (i as f32 * std::f32::consts::TAU * 50.0 / 16_000.0).sin())
        .collect();
    for (name, audio) in [
        ("silence", vec![0.0; 16_000 * 3]),
        ("hiss", hiss(0.01, 16_000 * 3)),
        ("hum", hum),
    ] {
        assert!(
            !silence::has_sound(&audio),
            "{name} stops at the energy gate"
        );
        assert_eq!(
            w.transcribe(request(&model, audio)).unwrap(),
            Transcript::NoSpeech,
            "{name}"
        );
    }
    assert_eq!(w.loads(), 0, "the gate never needed the model");
}

#[test]
#[ignore = "known gap (design 18): whisper.cpp's no-speech probability is near 0 here and tiny says \"Thank you.\""]
fn noise_bursts_pass_the_gate_and_whisper_finds_no_speech() {
    let Some(model) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    // Hiss switched on and off every 300 ms: not steady, so the energy gate lets it through to Whisper, whose
    // no-speech probability must then decide.
    let mut audio = hiss(0.05, 16_000 * 4);
    audio
        .iter_mut()
        .enumerate()
        .filter(|(i, _)| (i / 4800) % 2 == 0)
        .for_each(|(_, x)| *x *= 0.02);
    assert!(silence::has_sound(&audio));
    assert_eq!(
        w.transcribe(request(&model, audio)).unwrap(),
        Transcript::NoSpeech
    );
    assert_eq!(w.loads(), 1);
}

#[test]
fn speech_in_noise_is_transcribed() {
    let Some(model) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    let speech = fixture("speech.wav");
    let mut audio = hiss(0.01, 16_000);
    let n = speech.len();
    audio.extend(speech.iter().zip(hiss(0.01, n)).map(|(s, x)| s + x));
    audio.extend(hiss(0.01, 16_000));
    let text = words(&w.transcribe(request(&model, audio)).unwrap());
    assert!(text.contains(FIXTURE_WORD), "{text}");
}

#[test]
fn cancel_stops_inference() {
    let Some(model) = tiny() else { return };
    let w = std::sync::Arc::new(WhisperTranscriber::new().unwrap());
    // Five minutes of speech (the default limit) takes seconds; cancel shortly after it starts.
    let speech = fixture("speech.wav");
    let audio: Vec<f32> = speech.iter().cycle().take(16_000 * 300).copied().collect();
    let r = request(&model, audio);
    let token = r.cancel.clone();
    w.preload(&model);
    let started = Instant::now();
    let worker = std::thread::spawn({
        let w = std::sync::Arc::clone(&w);
        move || w.transcribe(r)
    });
    std::thread::sleep(Duration::from_millis(200));
    token.cancel();
    assert_eq!(worker.join().unwrap(), Err(TranscribeError::Cancelled));
    let took = started.elapsed();
    eprintln!("cancelled after {took:?}");
    assert!(took < Duration::from_secs(3), "cancel took {took:?}");
    // The transcriber still works afterwards, with the model still loaded.
    let text = words(
        &w.transcribe(request(&model, fixture("speech.wav")))
            .unwrap(),
    );
    assert!(text.contains(FIXTURE_WORD), "{text}");
    assert_eq!(w.loads(), 1);
}

#[test]
fn missing_and_corrupt_models_fail_to_load() {
    let Some(_) = tiny() else { return };
    let w = WhisperTranscriber::new().unwrap();
    let speech = fixture("speech.wav");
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
