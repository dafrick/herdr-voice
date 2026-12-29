//! The real-model metrics: model load, real-time factor and Stop to text for tiny and base, and the peak memory.
//! They go through the [`Transcriber`] the release service uses, the release engine worker that `just perf-run`
//! builds into `target/model-worker/` (isolate-speech-engine task 4.4), and through the service. The model files
//! are those of `metrics.json`'s `models`, in the folder `EARFUL_PERF_MODELS` names (`just perf-run` fetches them);
//! a missing one fails the run with its name.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use earful::server::{Options, Server};
use earful::session::{ModelFiles, testmode};
use earful::transcribe::{
    CancelToken, CheckedFile, Language, Request, Script, Transcriber, Transcript, Vad,
};
use earful::worker::vulkan::{ShaderCache, environment};
use earful::worker::{Build, Builds, Policy, Setup, WorkerTranscriber};
use serde_json::{Value, json};

use crate::measure::{HANG, ms_since, now, until_event, until_status, wait_within, within};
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
pub fn model(role: &str) -> PathBuf {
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
pub fn fixture(name: &str) -> Vec<f32> {
    let mut r = hound::WavReader::open(fixtures().join(name)).unwrap();
    assert_eq!(r.spec().sample_rate, 16_000);
    r.samples::<i16>()
        .map(|s| f32::from(s.unwrap()) / f32::from(i16::MAX))
        .collect()
}

/// The release engine worker, which `just perf-run` builds.
pub fn worker_binary() -> PathBuf {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/model-worker/earful-transcribe");
    assert!(
        path.is_file(),
        "{} is missing: `just perf-run` builds it",
        path.display()
    );
    path
}

/// The transcriber the release service uses: Earful's policy over the release worker, with the service's thread
/// count and the model folder as its models folder.
pub fn worker() -> Arc<WorkerTranscriber> {
    Arc::new(
        WorkerTranscriber::new(Setup {
            builds: Ok(Builds::cpu_only(Build::new(worker_binary(), vec![]))),
            models: models_dir(),
            version: env!("CARGO_PKG_VERSION").into(),
            policy: Policy::Engine,
            clock: Arc::new(earful::worker::clock::RealClock::new()),
            log: Arc::new(|line: &str| eprintln!("{line}")),
            threads: None,
        })
        .unwrap(),
    )
}

/// The transcriber of a service that runs on the GPU: the release Vulkan worker (`target/vulkan-worker/`), with its
/// shader cache folder under `cache_home`, else the release CPU worker, as Earful's choice plans them when the GPU is
/// asked for. A run that falls back to the CPU fails where it checks [`on_gpu`].
fn vulkan_worker(cache_home: &Path) -> Arc<WorkerTranscriber> {
    let cache = ShaderCache::new(cache_home, env!("CARGO_PKG_VERSION")).unwrap();
    let folder = cache.folder();
    let gpu = Build {
        args: vec!["--shader-cache".into(), folder.clone().into()],
        env: environment(|name| std::env::var_os(name), &folder),
        cache: Some(cache),
        ..Build::new(crate::worker::vulkan_binary(), vec![])
    };
    Arc::new(
        WorkerTranscriber::new(Setup {
            builds: Ok(Builds {
                gpu: Some(gpu),
                cpu: Build::new(worker_binary(), vec![]),
                gpu_asked: true,
                forced: true,
            }),
            models: models_dir(),
            version: env!("CARGO_PKG_VERSION").into(),
            policy: Policy::Engine,
            clock: Arc::new(earful::worker::clock::RealClock::new()),
            log: Arc::new(|line: &str| eprintln!("{line}")),
            threads: None,
        })
        .unwrap(),
    )
}

/// Fails unless `t`'s worker ran on the GPU: a measurement on the CPU would pass for a GPU one.
fn on_gpu(t: &WorkerTranscriber) {
    assert_eq!(
        t.on(),
        earful_proto::types::Backend::Vulkan,
        "the Vulkan worker did not run on the GPU"
    );
}

/// [`worker`] as the session sees it.
fn transcriber() -> Arc<dyn Transcriber> {
    worker()
}

/// The VAD of the model folder.
fn vad() -> Vad {
    Vad::File(CheckedFile::unchecked(model("vad")))
}

fn request(whisper: &Path, vad: &Vad, audio: Vec<f32>) -> Request {
    Request {
        model: CheckedFile::unchecked(whisper),
        audio,
        language: Language::Code("en".into()),
        vocabulary: vec![],
        vad: vad.clone(),
        cancel: CancelToken::new(),
    }
}

/// One transcription of `audio`, within the hang ceiling: its outcome, or its error.
fn try_transcribe(
    t: &Arc<dyn Transcriber>,
    whisper: &Path,
    vad: &Vad,
    audio: &[f32],
) -> Result<Transcript, earful::transcribe::TranscribeError> {
    let (t, request) = (Arc::clone(t), request(whisper, vad, audio.to_vec()));
    within(HANG, "a transcription", move || t.transcribe(request))
}

/// One transcription of `audio`, within the hang ceiling.
fn transcribe(t: &Arc<dyn Transcriber>, whisper: &Path, vad: &Vad, audio: &[f32]) -> Transcript {
    try_transcribe(t, whisper, vad, audio).expect("the transcription runs")
}

/// Milliseconds `f` takes, by the real clock: the measurements' timer, which the pure checks replace.
fn timed(f: &mut dyn FnMut()) -> f64 {
    let started = now();
    f();
    ms_since(started)
}

/// Milliseconds one transcription of `audio` takes.
fn transcribe_ms(t: &Arc<dyn Transcriber>, whisper: &Path, vad: &Vad, audio: &[f32]) -> f64 {
    let started = now();
    transcribe(t, whisper, vad, audio);
    ms_since(started)
}

/// A model load sample: the first transcription after the preload less a warm one. A negative one means the
/// measurement is wrong, so it fails instead of counting as 0.
fn load_sample(role: &str, first: f64, warm: f64) -> f64 {
    let load = first - warm;
    assert!(
        load >= 0.0,
        "model load of {role} is negative: the first transcription took {first} ms, a warm one {warm} ms"
    );
    load
}

/// Loading `role`'s model into a fresh transcriber, with the file in the page cache. Requests run in order after
/// the preload, so a request of digital silence (the energy gate answers it without the VAD or Whisper) returns once
/// the load is done: the load is that request after the preload less the same request warm. A real transcription
/// would hide the load in its own variance, which is larger than tiny's load.
fn model_load_ms(role: &str) -> f64 {
    let whisper = model(role);
    std::fs::read(&whisper).unwrap();
    // The other model starts the worker and loads the VAD, before the sample.
    let other = model(if role == "tiny" { "base" } else { "tiny" });
    let (typing, speech) = (fixture("noise-keyboard.wav"), fixture("speech.wav"));
    let samples = (0..MODEL_SAMPLES)
        .map(|_| {
            load_once(
                &transcriber(),
                &whisper,
                &other,
                &vad(),
                role,
                (&typing, &speech),
                &mut timed,
            )
        })
        .collect();
    median(samples)
}

/// One load sample on the fresh transcriber `t`. The worker is started and the VAD loaded first, by `typing` with
/// the `other` Whisper model, which the service sends with every request past the energy gate, so neither the start
/// nor the VAD's load is counted; the worker then holds `other`, and the sample is the load of `whisper` in its
/// place. The silent request answers even when the load failed, so `speech` must then give text: a load that failed
/// fails the measurement instead of counting as fast.
fn load_once(
    t: &Arc<dyn Transcriber>,
    whisper: &Path,
    other: &Path,
    vad: &Vad,
    role: &str,
    (typing, speech): (&[f32], &[f32]),
    time: &mut dyn FnMut(&mut dyn FnMut()) -> f64,
) -> f64 {
    let silence = vec![0.0; 16_000];
    assert_eq!(
        transcribe(t, other, vad, typing),
        Transcript::NoSpeech,
        "the VAD loads on typing alone"
    );
    let mut outcome = None;
    let first = time(&mut || {
        t.preload(&CheckedFile::unchecked(whisper));
        outcome = Some(try_transcribe(t, whisper, vad, &silence));
    });
    assert_eq!(
        outcome,
        Some(Ok(Transcript::NoSpeech)),
        "the silent request after the preload of {role}"
    );
    let warm = time(&mut || {
        transcribe(t, whisper, vad, &silence);
    });
    match try_transcribe(t, whisper, vad, speech) {
        Ok(Transcript::Text(text)) if !text.is_empty() => {}
        other => panic!("the model of {role} did not load: speech gave {other:?}"),
    }
    load_sample(role, first, warm)
}

/// Transcription time over audio length, warm, on each fixture, in `t`'s worker.
fn rtf(role: &str, t: Arc<dyn Transcriber>) -> f64 {
    let whisper = model(role);
    let mut samples = Vec::new();
    for name in RTF_FIXTURES {
        let audio = fixture(name);
        let seconds = audio.len() as f64 / 16_000.0;
        transcribe_ms(&t, &whisper, &vad(), &audio);
        for _ in 0..MODEL_SAMPLES {
            samples.push(transcribe_ms(&t, &whisper, &vad(), &audio) / 1000.0 / seconds);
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
    metric::record("rtf.tiny", rtf("tiny", transcriber()));
    metric::record("rtf.base", rtf("base", transcriber()));
}

/// base's real-time factor on the GPU, in the release Vulkan worker.
#[test]
fn rtf_base_vulkan() {
    if !metric::enabled() || !crate::worker::gpu() {
        return;
    }
    let home = crate::svc_common::scratch::Scratch::new("perf-rtf-vulkan");
    let t = vulkan_worker(&home);
    metric::record("rtf.base.vulkan", rtf("base", t.clone()));
    on_gpu(&t);
}

/// The peak resident memory of process `pid` (`self` for this one), in MiB.
fn rss_peak_mib(pid: &str) -> f64 {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let kib: f64 = status
        .lines()
        .find_map(|l| l.strip_prefix("VmHWM:"))
        .and_then(|v| v.trim().trim_end_matches("kB").trim().parse().ok())
        .unwrap_or_else(|| panic!("VmHWM in /proc/{pid}/status"));
    kib / 1024.0
}

/// The ceiling of the base dictations' process: it loads base and does several dictations, so more than one hang
/// ceiling of real work; the ceiling catches a hang, it does not time the work.
const PEAK_HANG: Duration = Duration::from_secs(HANG.as_secs() * 3); // timing: the base process's hang ceiling

/// The test [`base_dictations_and_their_peak`] runs, in a process of its own.
const PEAK_TEST: &str = "models::base_dictations_and_their_peak";

/// This test binary, `exe`, running only [`base_dictations_and_their_peak`].
fn peak_process(exe: &Path) -> Command {
    let mut c = Command::new(exe);
    c.args(["--exact", PEAK_TEST, "--ignored", "--test-threads=1"])
        .env("EARFUL_PERF_PEAK_PROCESS", "1")
        .stdout(Stdio::piped());
    c
}

/// Stop to `event.result` through the service, with `speech.wav` as the microphone and `role`'s model, warm, in
/// `t`'s worker.
async fn stop_to_text_ms(role: &str, t: Arc<WorkerTranscriber>) -> f64 {
    median(stop_to_text_samples(role, t, MODEL_SAMPLES).await)
}

/// Stop to `event.result` of `count` dictations in a row, as [`stop_to_text_ms`] does them, each sample in order:
/// the first is the first dictation of `t`'s worker, the others are warm.
async fn stop_to_text_samples(role: &str, t: Arc<WorkerTranscriber>, count: usize) -> Vec<f64> {
    let whisper = model(role);
    let vad = model("vad");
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
    for _ in 0..count {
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
    samples
}

/// base on the GPU through the service, in the release Vulkan worker: the first dictation of each new worker, its
/// shader cache folder empty (`.cold`, design 8), and its third (warm: by then any pipeline a later dictation could
/// still compile has been). A new worker and folder per sample.
#[tokio::test(flavor = "multi_thread")]
async fn stop_to_text_ms_base_vulkan_cold_and_warm() {
    if !metric::enabled() || !crate::worker::gpu() {
        return;
    }
    let (mut cold, mut warm) = (Vec::new(), Vec::new());
    for i in 0..MODEL_SAMPLES {
        let home = crate::svc_common::scratch::Scratch::new(&format!("perf-vulkan-{i}"));
        let t = vulkan_worker(&home);
        let samples = stop_to_text_samples("base", Arc::clone(&t), 3).await;
        on_gpu(&t);
        cold.push(samples[0]);
        warm.push(samples[2]);
    }
    metric::record("stop_to_text_ms.base.vulkan.cold", median(cold));
    metric::record("stop_to_text_ms.base.vulkan", median(warm));
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_to_text_ms_and_rss_peak_mib() {
    if !metric::enabled() {
        return;
    }
    metric::record(
        "stop_to_text_ms.tiny",
        stop_to_text_ms("tiny", worker()).await,
    );
    // base, and the peak of a service that loads base and transcribes with it, in a fresh process with a fresh
    // worker: nothing tiny or the other measurements held counts.
    let exe = std::env::current_exe().unwrap();
    let out = tokio::task::block_in_place(|| {
        wait_within(
            peak_process(&exe).spawn().unwrap(),
            "the base dictations' process",
            PEAK_HANG,
        )
    });
    assert!(
        out.status.success(),
        "the base dictations' process failed: {}",
        out.status
    );
}

/// Run by [`stop_to_text_ms_and_rss_peak_mib`] in a process of its own, which loads only base.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "run in a process of its own by stop_to_text_ms_and_rss_peak_mib"]
async fn base_dictations_and_their_peak() {
    if !metric::enabled() || std::env::var_os("EARFUL_PERF_PEAK_PROCESS").is_none_or(|v| v != "1") {
        return;
    }
    let t = worker();
    metric::record(
        "stop_to_text_ms.base",
        stop_to_text_ms("base", Arc::clone(&t)).await,
    );
    // The service's peak and its worker's, which holds the model: the two processes a dictation takes. The worker
    // is still running, held by `t` and the service.
    let pid = t.last_pid().expect("the dictations started a worker");
    metric::record(
        "rss_peak_mib",
        rss_peak_mib("self") + rss_peak_mib(&pid.to_string()),
    );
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
    let limit = Duration::from_millis(10); // timing: the ceiling under test
    let _ = within(limit, "a transcription", move || never.recv());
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

/// A transcriber whose model load fails or succeeds as told: digital silence is no speech whatever was loaded (as
/// the energy gate answers it), anything else before a preload is no speech (as the VAD answers typing), and after
/// one, the load's error or a text.
struct FakeLoad {
    fails: bool,
    preloaded: std::sync::atomic::AtomicBool,
}

impl Transcriber for FakeLoad {
    fn preload(&self, _: &CheckedFile) {
        self.preloaded
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
    fn transcribe(&self, r: Request) -> Result<Transcript, earful::transcribe::TranscribeError> {
        if r.audio.iter().all(|s| *s == 0.0)
            || !self.preloaded.load(std::sync::atomic::Ordering::SeqCst)
        {
            return Ok(Transcript::NoSpeech);
        }
        if self.fails {
            return Err(earful::transcribe::TranscribeError::Load {
                model: r.model.path.clone(),
                message: "corrupt".into(),
            });
        }
        Ok(Transcript::Text("words".into()))
    }
}

/// A clock for the pure checks: each timed call takes the next of `times`, in milliseconds, whatever it really
/// took, so no check depends on elapsed time.
fn fake_times(times: &[f64]) -> impl FnMut(&mut dyn FnMut()) -> f64 + '_ {
    let mut next = times.iter();
    move |f| {
        f();
        *next.next().expect("a time for every timed call")
    }
}

/// A pure check: a load that fails fails the measurement, though the silent request answered at once.
#[test]
#[should_panic(expected = "the model of tiny did not load")]
fn a_failed_load_fails_the_measurement() {
    let t: Arc<dyn Transcriber> = Arc::new(FakeLoad {
        fails: true,
        preloaded: false.into(),
    });
    let mut time = fake_times(&[100.0, 1.0]);
    load_once(
        &t,
        Path::new("/m"),
        Path::new("/o"),
        &Vad::Off,
        "tiny",
        (&[0.5; 160], &[0.5; 160]),
        &mut time,
    );
}

/// A pure check: the sample is the silent request after the preload less the same request warm.
#[test]
fn a_load_that_worked_gives_its_sample() {
    let t: Arc<dyn Transcriber> = Arc::new(FakeLoad {
        fails: false,
        preloaded: false.into(),
    });
    let mut time = fake_times(&[100.0, 1.0]);
    let sample = load_once(
        &t,
        Path::new("/m"),
        Path::new("/o"),
        &Vad::Off,
        "tiny",
        (&[0.5; 160], &[0.5; 160]),
        &mut time,
    );
    assert_eq!(sample, 99.0);
}

/// A pure check: the base dictations' process does real work, so its ceiling is three hang ceilings.
#[test]
fn the_base_process_has_three_hang_ceilings() {
    assert_eq!(PEAK_HANG, HANG * 3);
}
