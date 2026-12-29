//! What the model tests share: the switch, the models, the fixtures and the word error rate.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use earful::models::catalogue;
use earful::transcribe::{CancelToken, Language, Request, Transcript, Vad};
use earful::worker::{Build, Builds, Policy, Setup, WorkerTranscriber};

/// The models these tests use, with their pinned URL and SHA-256: the list `just model-test` also fetches.
pub const MODELS_JSON: &str = include_str!("models.json");

/// How long a model test waits for a state before it fails as hung: `HANG`, but long enough for a cold model load
/// on CI. Not a speed limit, so never lowered.
// timing: the model tests' hang ceiling itself
pub const MODEL_HANG: Duration = Duration::from_secs(300);

/// Waits until `done` holds, up to `MODEL_HANG`; false if it never did.
pub fn wait(mut done: impl FnMut() -> bool) -> bool {
    // timing: the deadline is the model tests' hang ceiling
    let deadline = Instant::now() + MODEL_HANG;
    while !done() {
        // timing: the deadline is the model tests' hang ceiling
        if Instant::now() > deadline {
            return false;
        }
        // timing: a poll interval, not a limit
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

/// The multilingual Whisper models the tests run, smallest first.
pub const TINY: &str = "ggml-tiny.bin";
pub const BASE: &str = "ggml-base.bin";

/// Whether model tests are on (`EARFUL_MODEL_TEST=1`); says why not when they are off.
pub fn enabled() -> bool {
    if std::env::var_os("EARFUL_MODEL_TEST").is_some_and(|v| v == "1") {
        return true;
    }
    eprintln!("skipped: set EARFUL_MODEL_TEST=1 to run the real-model tests");
    false
}

/// The file `name` of `models.json` in the cache, downloaded and checked when missing; `None` when model tests are
/// off. Tests run in parallel; each download happens once per process, into a file only this process writes,
/// which is renamed into place when its checksum matches.
pub fn model(name: &str) -> Option<PathBuf> {
    if !enabled() {
        return None;
    }
    static FETCHED: Mutex<Vec<(String, PathBuf)>> = Mutex::new(Vec::new());
    let mut fetched = FETCHED.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, path)) = fetched.iter().find(|(n, _)| n == name) {
        return Some(path.clone());
    }
    let path = fetch(name);
    fetched.push((name.to_owned(), path.clone()));
    Some(path)
}

/// The tiny model and the Silero VAD model, or `None` when model tests are off.
pub fn models() -> Option<(PathBuf, PathBuf)> {
    Some((model(TINY)?, model(catalogue::VAD_FILE)?))
}

/// The URL, SHA-256 and size of `file` in `models.json`.
pub fn listed(file: &str) -> (String, String, u64) {
    let list: serde_json::Value = serde_json::from_str(MODELS_JSON).unwrap();
    let entry = list["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["name"] == file)
        .unwrap_or_else(|| panic!("{file} is not in models.json"));
    (
        entry["url"].as_str().unwrap().to_owned(),
        entry["sha256"].as_str().unwrap().to_owned(),
        entry["size"].as_u64().unwrap(),
    )
}

/// The folder the models are fetched to, and the transcribers' models folder.
pub fn cache() -> PathBuf {
    std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .expect("XDG_CACHE_HOME or HOME")
        .join("earful-test-models")
}

fn fetch(file: &str) -> PathBuf {
    let (url, sha256, _) = listed(file);
    let cache = cache();
    let model = cache.join(file);
    if model.is_file() {
        return model;
    }
    std::fs::create_dir_all(&cache).unwrap();
    // Another process may download at the same time: each writes its own file, and a rename is atomic.
    let partial = cache.join(format!("{file}.partial-{}", std::process::id()));
    let ok = Command::new("curl")
        .arg("-fsSL")
        .arg("-o")
        .arg(&partial)
        .arg(&url)
        .status()
        .unwrap();
    assert!(ok.success(), "download failed");
    let out = Command::new("sha256sum").arg(&partial).output().unwrap();
    let sum = String::from_utf8_lossy(&out.stdout);
    if !sum.starts_with(&sha256) {
        let _ = std::fs::remove_file(&partial);
        panic!("checksum mismatch: {sum}");
    }
    std::fs::rename(&partial, &model).unwrap();
    model
}

/// The release engine worker (no test mode) that `just model-test` builds into `target/model-worker/`: the
/// service's model tests run the engine in it, as the release service does (isolate-speech-engine task 4.4).
pub fn worker_binary() -> PathBuf {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/model-worker/earful-transcribe");
    assert!(
        path.is_file(),
        "{} is missing: `just model-test` builds it",
        path.display()
    );
    path
}

/// The service's transcriber with Earful's policy over the release worker, whose models must be beneath `models`,
/// and Whisper on `threads` threads (`None`: the service's rule).
pub fn transcriber_in(models: &Path, threads: Option<u32>) -> WorkerTranscriber {
    WorkerTranscriber::new(Setup {
        builds: Ok(Builds::cpu_only(Build::new(worker_binary(), vec![]))),
        models: models.to_path_buf(),
        version: env!("CARGO_PKG_VERSION").into(),
        policy: Policy::Engine,
        clock: Arc::new(earful::worker::clock::RealClock::new()),
        log: Arc::new(|line: &str| eprintln!("{line}")),
        threads,
    })
    .unwrap()
}

/// [`transcriber_in`] the model cache, with the service's thread count.
pub fn transcriber() -> WorkerTranscriber {
    transcriber_in(&cache(), None)
}

/// The folder of the fixtures.
pub fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/models/fixtures")
}

/// A fixture's samples (16 kHz mono 16-bit), in [-1, 1].
pub fn fixture(name: &str) -> Vec<f32> {
    let mut r = hound::WavReader::open(fixtures().join(name)).unwrap();
    assert_eq!(r.spec().sample_rate, 16_000);
    assert_eq!(r.spec().channels, 1);
    r.samples::<i16>()
        .map(|s| f32::from(s.unwrap()) / f32::from(i16::MAX))
        .collect()
}

pub fn request(model: &Path, audio: Vec<f32>) -> Request {
    Request {
        model: earful::transcribe::CheckedFile::unchecked(model),
        audio,
        language: Language::Code("en".into()),
        vocabulary: vec![],
        vad: Vad::Own,
        cancel: CancelToken::new(),
    }
}

pub fn words(t: &Transcript) -> String {
    match t {
        Transcript::Text(t) => t.to_lowercase(),
        Transcript::NoSpeech => panic!("expected speech, got no speech"),
    }
}

/// White noise of peak `amplitude`, `n` samples.
pub fn hiss(amplitude: f32, n: usize) -> Vec<f32> {
    let mut seed = 7u32;
    (0..n)
        .map(|_| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0) * amplitude
        })
        .collect()
}

/// The words of `text` for scoring: lower case, `ß` as `ss`, apostrophes kept inside words, every other mark a
/// space.
pub fn normalized(text: &str) -> Vec<String> {
    let text = text
        .to_lowercase()
        .replace('ß', "ss")
        .replace(['’', 'ʼ'], "'");
    text.split(|c: char| !(c.is_alphanumeric() || c == '\''))
        .map(|w| w.trim_matches('\''))
        .filter(|w| !w.is_empty())
        .map(str::to_owned)
        .collect()
}

/// The word error rate of `heard` against `reference`: substitutions, deletions and insertions over the words of
/// the reference, after [`normalized`].
pub fn word_error_rate(reference: &str, heard: &str) -> f64 {
    let r = normalized(reference);
    let h = normalized(heard);
    // Levenshtein distance over words, one row at a time.
    let mut row: Vec<usize> = (0..=h.len()).collect();
    for (i, rw) in r.iter().enumerate() {
        let mut prev = row[0];
        row[0] = i + 1;
        for (j, hw) in h.iter().enumerate() {
            let substitute = prev + usize::from(rw != hw);
            prev = row[j + 1];
            row[j + 1] = substitute.min(row[j] + 1).min(row[j + 1] + 1);
        }
    }
    row[h.len()] as f64 / r.len().max(1) as f64
}

#[test]
fn word_error_rate_counts_word_edits() {
    assert_eq!(
        word_error_rate("Er faßt ihn sicher.", "er fasst ihn sicher"),
        0.0
    );
    assert_eq!(word_error_rate("a b c d", "a x c d"), 0.25);
    assert_eq!(word_error_rate("a b c d", "a c d"), 0.25);
    assert_eq!(word_error_rate("a b c d", "a b c d e f"), 0.5);
    assert_eq!(
        word_error_rate("Once upon a — midnight", "once, upon a midnight!"),
        0.0
    );
    assert_eq!(
        word_error_rate("'Tis some visitor", "tis some visitor"),
        0.0
    );
}
