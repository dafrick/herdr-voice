//! The real-model metrics: model load, real-time factor and Stop to text for tiny and base, and the peak memory.
//! They go through the [`Transcriber`] the service itself uses (`Deps::system`) and through the service, never a
//! named engine, so they measure whichever engine Earful has. The model files are those of `metrics.json`'s
//! `models`, in the folder `EARFUL_PERF_MODELS` names (`just perf-run` fetches them); a missing one fails the run
//! with its name.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use earful::server::{Options, Server};
use earful::session::{Deps, ModelFiles, testmode};
use earful::transcribe::{CancelToken, CheckedFile, Language, Request, Script, Transcriber, Vad};
use serde_json::{Value, json};

use crate::measure::{ms_since, now, until_event, until_status};
use crate::metric::{self, median};
use crate::svc_common::{call, connect_hello};

/// Samples per model for the slower metrics: each is a transcription.
const MODEL_SAMPLES: usize = 3;

/// The fixtures the real-time factor is read on: speech of 5 s and of about 20 s.
const RTF_FIXTURES: [&str; 2] = ["speech.wav", "en-raven.wav"];

/// The model folder; panics when `EARFUL_PERF_MODELS` is not set, as `just perf-run` always sets it.
fn models_dir() -> PathBuf {
    std::env::var_os("EARFUL_PERF_MODELS")
        .map(PathBuf::from)
        .expect("EARFUL_PERF_MODELS names the model folder; `just perf-run` sets it")
}

/// The file of `role` (`tiny`, `base` or `vad`) in the model folder; panics with its name when it is missing.
fn model(role: &str) -> PathBuf {
    model_in(&models_dir(), role)
}

/// The file of `role` in `dir`; panics with its name when it is missing.
fn model_in(dir: &Path, role: &str) -> PathBuf {
    let list: Value = serde_json::from_str(include_str!("metrics.json")).unwrap();
    let file = list["models"][role]
        .as_str()
        .unwrap_or_else(|| panic!("metrics.json has no model for {role}"));
    let path = dir.join(file);
    assert!(path.is_file(), "{file} is missing from {}", dir.display());
    path
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/models/fixtures")
}

/// A fixture's samples, 16 kHz mono, in [-1, 1].
fn fixture(name: &str) -> Vec<f32> {
    let mut r = hound::WavReader::open(fixtures().join(name)).unwrap();
    assert_eq!(r.spec().sample_rate, 16_000);
    r.samples::<i16>()
        .map(|s| f32::from(s.unwrap()) / f32::from(i16::MAX))
        .collect()
}

/// The transcriber the service uses.
fn transcriber() -> Arc<dyn Transcriber> {
    Deps::system(None).transcriber
}

fn request(whisper: &Path, audio: Vec<f32>) -> Request {
    Request {
        model: CheckedFile::unchecked(whisper),
        audio,
        language: Language::Code("en".into()),
        vocabulary: vec![],
        vad: Vad::File(CheckedFile::unchecked(model("vad"))),
        cancel: CancelToken::new(),
    }
}

/// Milliseconds one transcription of `audio` takes.
fn transcribe_ms(t: &dyn Transcriber, whisper: &Path, audio: &[f32]) -> f64 {
    let started = now();
    t.transcribe(request(whisper, audio.to_vec()))
        .expect("the transcription runs");
    ms_since(started)
}

/// Loading `role`'s model into a fresh transcriber, with the file in the page cache: the first transcription
/// after the preload (requests wait for the load) less a warm one of the same audio.
fn model_load_ms(role: &str) -> f64 {
    let whisper = model(role);
    std::fs::read(&whisper).unwrap();
    let audio = fixture("speech.wav");
    let mut samples = Vec::new();
    for _ in 0..MODEL_SAMPLES {
        let t = transcriber();
        let started = now();
        t.preload(&CheckedFile::unchecked(&whisper));
        t.transcribe(request(&whisper, audio.clone()))
            .expect("the transcription runs");
        let first = ms_since(started);
        let warm = transcribe_ms(&*t, &whisper, &audio);
        samples.push((first - warm).max(0.0));
    }
    median(samples)
}

/// Transcription time over audio length, warm, on each fixture.
fn rtf(role: &str) -> f64 {
    let whisper = model(role);
    let t = transcriber();
    let mut samples = Vec::new();
    for name in RTF_FIXTURES {
        let audio = fixture(name);
        let seconds = audio.len() as f64 / 16_000.0;
        transcribe_ms(&*t, &whisper, &audio);
        for _ in 0..MODEL_SAMPLES {
            samples.push(transcribe_ms(&*t, &whisper, &audio) / 1000.0 / seconds);
        }
    }
    median(samples)
}

#[test]
fn model_load_ms_tiny_and_base() {
    if !metric::enabled() {
        return;
    }
    metric::record("model_load_ms.tiny", model_load_ms("tiny"));
    metric::record("model_load_ms.base", model_load_ms("base"));
}

#[test]
fn rtf_tiny_and_base() {
    if !metric::enabled() {
        return;
    }
    metric::record("rtf.tiny", rtf("tiny"));
    metric::record("rtf.base", rtf("base"));
}

/// The peak resident memory since the last reset, in MiB.
fn rss_peak_mib() -> f64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let kib: f64 = status
        .lines()
        .find_map(|l| l.strip_prefix("VmHWM:"))
        .and_then(|v| v.trim().trim_end_matches("kB").trim().parse().ok())
        .expect("VmHWM in /proc/self/status");
    kib / 1024.0
}

/// Resets the peak resident memory to the current (Linux: `5` to `clear_refs`).
fn reset_rss_peak() {
    std::fs::write("/proc/self/clear_refs", "5").expect("the peak memory resets");
}

/// Stop to `event.result` through the service, with `speech.wav` as the microphone and `role`'s model, warm.
async fn stop_to_text_ms(role: &str) -> f64 {
    let whisper = model(role);
    let vad = model("vad");
    let t = transcriber();
    t.preload(&CheckedFile::unchecked(&whisper));
    let audio = json!({"source": "wav", "path": "speech.wav", "at_end": "silence"});
    let body = json!({"version": 1, "audio": audio, "clipboard": {"to": "unavailable"}});
    let script = Script::parse(&body.to_string(), &fixtures()).unwrap();
    let mut deps = testmode::scripted(&script, None).unwrap();
    deps.transcriber = t;
    deps.model = Some(Arc::new(move |_| {
        Ok(ModelFiles {
            whisper: CheckedFile::unchecked(&whisper),
            vad: Some(CheckedFile::unchecked(&vad)),
        })
    }));
    let mut options = Options::new(earful::config::defaults());
    options.engine = deps;
    let server = Server::bind(options).await.unwrap();
    let info = server.connection_info();
    tokio::spawn(server.run(std::future::pending(), || {}));
    let mut ws = connect_hello(&info).await;
    let mut id = 1;
    call(
        &mut ws,
        id,
        "events.subscribe",
        json!({"topics": ["result"]}),
    )
    .await;
    let mut samples = Vec::new();
    for _ in 0..MODEL_SAMPLES {
        id += 1;
        let reply = call(&mut ws, id, "dictation.start", json!({"sink": "return"})).await;
        let session = reply["result"]["id"]
            .as_str()
            .expect("a dictation id")
            .to_owned();
        until_status(&mut ws, &mut id, |s| {
            s["sessions"][0]["state"] == "recording"
        })
        .await;
        // The speech plays for 5 s; Stop comes after it, as a person would stop.
        tokio::time::sleep(std::time::Duration::from_millis(5500)).await; // timing: lets the recorded speech play
        let stopped = now();
        id += 1;
        call(&mut ws, id, "dictation.finish", json!({"id": session})).await;
        let result = until_event(&mut ws, "event.result", |r| r["id"] == session.as_str()).await;
        samples.push(ms_since(stopped));
        assert!(
            result["text"].as_str().is_some_and(|t| !t.is_empty()),
            "{result}"
        );
        until_status(&mut ws, &mut id, |s| s["sessions"] == json!([])).await;
    }
    median(samples)
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_to_text_ms_and_rss_peak_mib() {
    if !metric::enabled() {
        return;
    }
    metric::record("stop_to_text_ms.tiny", stop_to_text_ms("tiny").await);
    // The peak of a service that loads base and transcribes with it; the earlier measurements' peaks do not count.
    reset_rss_peak();
    metric::record("stop_to_text_ms.base", stop_to_text_ms("base").await);
    metric::record("rss_peak_mib", rss_peak_mib());
}

/// A pure check, so it runs in `just check`: a run that lacks a model says which.
#[test]
#[should_panic(expected = "ggml-base.bin is missing from /nonexistent")]
fn a_missing_model_is_named() {
    model_in(Path::new("/nonexistent"), "base");
}

/// A pure check: a load sample whose first transcription was faster than the warm one is refused, not made 0.
#[test]
#[should_panic(expected = "model load of tiny is negative")]
fn a_negative_load_sample_fails() {
    load_sample("tiny", 900.0, 1000.0);
}

#[test]
fn a_load_sample_is_the_first_transcription_less_the_warm_one() {
    assert_eq!(load_sample("tiny", 1500.0, 1000.0), 500.0);
}

/// A pure check: a call that never returns fails at its ceiling, naming it, instead of hanging the run.
#[test]
#[should_panic(expected = "a transcription did not end")]
fn a_call_that_hangs_fails_at_its_ceiling() {
    let (_keep, never) = std::sync::mpsc::channel::<()>();
    within(Duration::from_millis(10), "a transcription", move || {
        never.recv()
    }); // timing: the ceiling under test
}

#[test]
fn a_call_within_its_ceiling_returns_its_value() {
    assert_eq!(within(HANG, "a sum", || 1 + 1), 2);
}

/// A pure check: the base dictations' peak is taken in a process of their own, which runs only that test.
#[test]
fn the_peak_runs_in_a_process_of_its_own() {
    let c = peak_process(Path::new("/perf"));
    let args: Vec<_> = c.get_args().map(|a| a.to_str().unwrap()).collect();
    assert_eq!(c.get_program(), "/perf");
    assert_eq!(
        args,
        [
            "--exact",
            "models::base_dictations_and_their_peak",
            "--ignored",
            "--test-threads=1"
        ]
    );
    assert!(
        c.get_envs()
            .any(|(k, v)| k == "EARFUL_PERF_PEAK_PROCESS" && v == Some("1".as_ref()))
    );
}
