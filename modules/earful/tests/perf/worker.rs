//! The engine worker's own costs (isolate-speech-engine design 14): its start, confined and without a model, on the
//! CPU and on the GPU; a restart after a crash; and the channel, five minutes of audio there and a reply back. Each
//! says which worker build it runs: the release ones where they can give the number, the test-mode one only for the
//! channel, whose number the engine's own work would hide.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use earful::transcribe::{
    CancelToken, CheckedFile, Language, Request, Transcriber, Transcript, Vad,
};
use earful::worker::clock::RealClock;
use earful::worker::vulkan::{ShaderCache, environment};
use earful::worker::{
    Build, Builds, GRACE, Policy, READY_WITHIN, Setup, Spawn, Supervisor, Worker, WorkerTranscriber,
};
use earful_engine_ipc::message::Device;

use crate::measure::{HANG, SAMPLES, ms_since, now, within};
use crate::metric::{self, median};
use crate::models::{self, fixture, model};
use crate::svc_common::scratch::Scratch;
use crate::svc_common::{pid_alive, wait_for};

/// A worker build `just perf-run` makes, in the target folder `folder`; panics with how to build it when missing.
fn build_in(folder: &str, recipe: &str) -> PathBuf {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target")
        .join(folder)
        .join("earful-transcribe");
    assert!(
        path.is_file(),
        "{} is missing: `just {recipe}` builds it, and `just perf-run` runs that",
        path.display()
    );
    path
}

/// The release Vulkan worker, which `just perf-run` builds on a machine with a GPU render node.
pub fn vulkan_binary() -> PathBuf {
    build_in("vulkan-worker", "earful-vulkan-worker-build")
}

/// The release worker with test mode: the scripted engine behind the real channel and sandbox.
fn scripted_binary() -> PathBuf {
    build_in("perf-worker", "earful-perf-worker-build")
}

/// Whether the GPU metrics are measured: `just perf-run` sets `EARFUL_PERF_GPU=1` where `/dev/dri` has a render node,
/// and builds the Vulkan worker then. Says why not when they are not.
pub fn gpu() -> bool {
    let on = gpu_on(std::env::var_os("EARFUL_PERF_GPU").as_deref());
    if !on {
        eprintln!("skipped: no GPU on this machine (EARFUL_PERF_GPU is not 1)");
    }
    on
}

fn gpu_on(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|v| v == "1")
}

/// How to start `binary` with `args` and `env`, its models folder in `dir`, for the measurements: real clock, no
/// stats, its stderr to this test's.
fn spawn(
    binary: PathBuf,
    dir: &Path,
    args: Vec<OsString>,
    env: Vec<(OsString, OsString)>,
) -> Spawn {
    Spawn {
        binary,
        models: dir.join("models"),
        args,
        env,
        version: env!("CARGO_PKG_VERSION").into(),
        stats: false,
        grace: GRACE,
        stderr: Box::new(|line: &str| eprintln!("{line}")),
        clock: Arc::new(RealClock::new()),
        ready_within: READY_WITHIN,
    }
}

/// Milliseconds from starting a worker to its `ready` (it is confined by then), for each of [`SAMPLES`] workers that
/// `spawn` describes; each is shut down before the next starts. `check` sees each `ready`.
fn start_samples(make: &dyn Fn(usize) -> Spawn, check: &dyn Fn(&Worker)) -> Vec<f64> {
    let supervisor = Supervisor::new().unwrap();
    (0..SAMPLES)
        .map(|i| {
            let spawn = make(i);
            let started = now();
            let worker = Worker::start(&supervisor, spawn).expect("the worker starts");
            let sample = ms_since(started);
            check(&worker);
            let (status, _) = worker.shutdown();
            assert!(status.expect("the worker exits").success());
            sample
        })
        .collect()
}

/// The release CPU worker (`target/model-worker/`), started to `ready`, confined, no model (budget 100 ms).
#[test]
fn worker_start_ms_cpu() {
    if !metric::enabled() {
        return;
    }
    let dir = Scratch::new("perf-worker-start-cpu");
    let samples = start_samples(
        &|_| spawn(models::worker_binary(), &dir, vec![], vec![]),
        &|w| {
            assert!(w.ready().devices.is_empty(), "the CPU build lists no GPU");
        },
    );
    metric::record("worker_start_ms.cpu", median(samples));
}

/// How to start the release Vulkan worker, its models folder in `dir` and a new, empty shader cache folder named
/// `name` there, as the service prepares one.
fn vulkan_spawn(dir: &Path, name: &str) -> Spawn {
    let cache = ShaderCache::new(&dir.join(name), env!("CARGO_PKG_VERSION"))
        .unwrap()
        .prepare(true)
        .unwrap();
    spawn(
        vulkan_binary(),
        dir,
        vec!["--shader-cache".into(), cache.clone().into()],
        environment(|name| std::env::var_os(name), &cache),
    )
}

/// The GPU the service would load models onto, of the devices a Vulkan worker's `ready` lists: the first Vulkan
/// device that is not a software rasteriser ([`earful::variant::gpu_index`]); its description, or why there is none.
fn usable_gpu(devices: &[Device]) -> Result<String, String> {
    let listed: Vec<(&str, &str)> = devices
        .iter()
        .map(|d| (d.kind.as_str(), d.description.as_str()))
        .collect();
    match earful::variant::gpu_index(&listed) {
        Some(i) => Ok(devices[i].description.clone()),
        None if devices.is_empty() => Err("the Vulkan worker listed no device".into()),
        None => Err(format!(
            "no GPU the service would use, only: {}",
            listed
                .iter()
                .map(|(_, d)| *d)
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

/// Run by `just perf-run` where `/dev/dri` has a render node, before the measurements: whether the release Vulkan
/// worker starts, confined, and lists a GPU the service would use. It writes `yes: <device>` or `no: <why>` to the file
/// `EARFUL_PERF_GPU_PROBE` names, so a machine without a usable GPU skips the GPU metrics instead of failing them.
#[test]
fn gpu_probe() {
    let Some(answer) = std::env::var_os("EARFUL_PERF_GPU_PROBE") else {
        return;
    };
    let dir = Scratch::new("perf-gpu-probe");
    let result = Worker::start(&Supervisor::new().unwrap(), vulkan_spawn(&dir, "cache"))
        .map_err(|e| format!("the Vulkan worker did not start: {e}"))
        .and_then(|worker| {
            let gpu = usable_gpu(&worker.ready().devices);
            let _ = worker.shutdown();
            gpu
        });
    let line = match result {
        Ok(device) => format!("yes: {device}"),
        Err(why) => format!("no: {}", why.replace('\n', " ")),
    };
    std::fs::write(answer, format!("{line}\n")).unwrap();
}

/// The release Vulkan worker (`target/vulkan-worker/`), started to `ready` with a GPU the service would use in it:
/// the probe. Each start has a new, empty shader cache folder.
#[test]
fn worker_start_ms_vulkan() {
    if !metric::enabled() || !gpu() {
        return;
    }
    let dir = Scratch::new("perf-worker-start-vulkan");
    let samples = start_samples(&|i| vulkan_spawn(&dir, &format!("cache-{i}")), &|w| {
        if let Err(why) = usable_gpu(&w.ready().devices) {
            panic!("the Vulkan worker has no GPU to measure: {why}");
        }
    });
    metric::record("worker_start_ms.vulkan", median(samples));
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

fn transcribe(
    t: &Arc<WorkerTranscriber>,
    whisper: &Path,
    vad: &Vad,
    audio: Vec<f32>,
) -> Transcript {
    let (t, request) = (Arc::clone(t), request(whisper, vad, audio));
    within(HANG, "a transcription", move || t.transcribe(request)).expect("the transcription runs")
}

/// Whether process `pid`, a child of this one, has ended and waits to be reaped: its main thread is a zombie and no
/// other thread of it is left. The main thread turns zombie before the others have gone, and only then can its
/// parent see it end.
fn ended(pid: u32) -> bool {
    match std::fs::read_dir(format!("/proc/{pid}/task")) {
        Ok(threads) => !pid_alive(pid) && threads.count() <= 1,
        Err(_) => true,
    }
}

/// The release CPU worker holding tiny is killed (`SIGKILL`, a crash); from then until a new worker has loaded tiny.
/// The load is over when a request of digital silence after the preload returns, as for `model_load_ms`. Each sample
/// has a transcriber of its own, so one crash never meets the backoff of the one before.
#[test]
fn worker_restart_ms() {
    if !metric::enabled() {
        return;
    }
    let tiny = model("tiny");
    let vad = Vad::File(CheckedFile::unchecked(model("vad")));
    let (speech, silence) = (fixture("speech.wav"), vec![0.0; 16_000]);
    let mut samples = Vec::new();
    for _ in 0..SAMPLES {
        let t = models::worker();
        t.preload(&CheckedFile::unchecked(&tiny));
        assert!(matches!(
            transcribe(&t, &tiny, &vad, speech.clone()),
            Transcript::Text(_)
        ));
        let pid = t.last_pid().expect("a worker runs");
        let crashed = now();
        std::process::Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .status()
            .unwrap();
        // The kernel has ended it: the transcriber finds it gone at the next preload, as after a real crash.
        wait_for(|| ended(pid).then_some(())).expect("the killed worker never ended");
        t.preload(&CheckedFile::unchecked(&tiny));
        assert_eq!(
            transcribe(&t, &tiny, &vad, silence.clone()),
            Transcript::NoSpeech
        );
        samples.push(ms_since(crashed));
        assert_ne!(t.last_pid(), Some(pid), "a new worker answered");
        // The new worker really loaded tiny.
        assert!(matches!(
            transcribe(&t, &tiny, &vad, speech.clone()),
            Transcript::Text(_)
        ));
    }
    metric::record("worker_restart_ms", median(samples));
}

/// Five minutes of audio to the worker and its reply back, warm, through the test-mode release worker
/// (`target/perf-worker/`): its scripted engine answers at once, so the time is the channel's (budget 50 ms). The
/// release worker cannot give this number, since its engine would transcribe the audio.
#[test]
fn ipc_ms_5min() {
    if !metric::enabled() {
        return;
    }
    let dir = Scratch::new("perf-ipc");
    let script = dir.join("script.json");
    std::fs::write(
        &script,
        r#"{"version": 1, "transcripts": [{"result": "text", "text": "five minutes"}]}"#,
    )
    .unwrap();
    let models_dir = dir.join("models");
    std::fs::create_dir_all(&models_dir).unwrap();
    let whisper = models_dir.join("model.bin");
    std::fs::write(&whisper, b"lmgg model").unwrap();
    let t = Arc::new(
        WorkerTranscriber::new(Setup {
            builds: Ok(Builds::cpu_only(Build::new(
                scripted_binary(),
                vec!["--test-script".into(), script.into()],
            ))),
            models: models_dir,
            version: env!("CARGO_PKG_VERSION").into(),
            policy: Policy::Scripted,
            clock: Arc::new(RealClock::new()),
            log: Arc::new(|line: &str| eprintln!("{line}")),
            threads: None,
        })
        .unwrap(),
    );
    // A tone, so nothing in the way could take it for silence.
    let audio: Vec<f32> = (0..16_000 * 300)
        .map(|i| (i as f32 * 0.0863).sin() * 0.3)
        .collect();
    let text = Transcript::Text("five minutes".into());
    // The first request starts the worker.
    assert_eq!(transcribe(&t, &whisper, &Vad::Off, audio.clone()), text);
    let mut samples = Vec::new();
    for _ in 0..SAMPLES {
        let request = audio.clone();
        let started = now();
        let got = transcribe(&t, &whisper, &Vad::Off, request);
        samples.push(ms_since(started));
        assert_eq!(got, text);
    }
    assert_eq!(t.starts(), 1, "one worker answered every request");
    metric::record("ipc_ms.5min", median(samples));
}

/// A pure check: the GPU metrics are on only for `EARFUL_PERF_GPU=1`, which `just perf-run` sets.
#[test]
fn the_gpu_metrics_are_on_only_where_perf_run_says_so() {
    assert!(gpu_on(Some("1".as_ref())));
    assert!(!gpu_on(Some("0".as_ref())));
    assert!(!gpu_on(None));
}

/// A pure check: the GPU measured is the one the service would use, never a software rasteriser.
#[test]
fn only_a_gpu_the_service_would_use_counts() {
    let device = |kind: &str, description: &str| Device {
        kind: kind.into(),
        name: "Vulkan0".into(),
        description: description.into(),
    };
    let soft = device("vulkan", "llvmpipe (LLVM 21.1.8, 256 bits)");
    let igpu = device("vulkan", "Intel(R) HD Graphics P630 (KBL GT2)");
    assert_eq!(
        usable_gpu(&[soft.clone(), igpu]),
        Ok("Intel(R) HD Graphics P630 (KBL GT2)".into())
    );
    assert_eq!(
        usable_gpu(&[soft]),
        Err("no GPU the service would use, only: llvmpipe (LLVM 21.1.8, 256 bits)".into())
    );
    assert_eq!(
        usable_gpu(&[]),
        Err("the Vulkan worker listed no device".into())
    );
}
