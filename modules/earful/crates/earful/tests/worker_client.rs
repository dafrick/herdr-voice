//! The service's worker client against the real test-mode worker binary (isolate-speech-engine task 4.1, design 5,
//! 12): its start and version check, loads with the open file, jobs and cancel, and each fault cue of the test
//! script's `worker` (task 3.3). Every wait is on an event: a reply, a stderr line, the end of the channel, an exit.
//!
//! The worker is the test-mode build in `target/test-worker/` that `just earful-test` makes first (task 5.3).
#![cfg(feature = "test-mode")]

use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};

/// The hang ceiling: a regression that would leave a wait hanging fails there instead.
#[path = "common/hang.rs"]
#[expect(dead_code, reason = "this test uses only part of the hang helpers")]
mod hang;
#[path = "common/scratch.rs"]
mod scratch;
use scratch::Scratch;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use earful::transcribe::{CancelToken, CheckedFile};
use earful::transcribe::{Language, Request, TranscribeError, Transcriber, Transcript, Vad};
use earful::worker::clock::{Clock, FakeClock, RealClock};
use earful::worker::vulkan::ShaderCache;
use earful::worker::{
    Build, Builds, GRACE, Lines, Policy, READY_WITHIN, SegmentResult, Setup, Spawn, Stage,
    Supervisor, Worker, WorkerError, WorkerTranscriber, backoff, job_within, load_within, stderr,
};
use earful_engine_ipc::message::{Begin, Mode, Role};
use earful_engine_ipc::{FrameError, Violation};
use earful_proto::types::Backend;

/// The test-mode worker binary, or a failure that says how to build it.
fn binary() -> PathBuf {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/test-worker/earful-transcribe");
    assert!(
        path.is_file(),
        "{} is missing: `just earful-test` builds the test-mode earful-transcribe there first",
        path.display()
    );
    path
}

/// A folder of the test's own with a script, a model file and the models folder, removed when the test ends.
struct Folder(Scratch);

fn folder(name: &str, worker: &str) -> Folder {
    let scratch = Scratch::new(&format!("earful-client-{name}"));
    let dir = scratch.to_path_buf();
    std::fs::write(
        dir.join("script.json"),
        format!(
            r#"{{"version": 1, "transcripts": [{{"result": "text", "text": "hello", "until": "open"}}], "worker": {worker}}}"#
        ),
    )
    .unwrap();
    std::fs::write(dir.join("model.bin"), b"lmgg model").unwrap();
    // The gate of the transcript: open unless a test holds the job.
    std::fs::write(dir.join("open"), "").unwrap();
    Folder(scratch)
}

/// Lines the worker's stderr gave, cleaned, and a channel that sees each as it comes.
fn lines() -> (
    stderr::Sink,
    Arc<Mutex<Vec<String>>>,
    mpsc::Receiver<String>,
) {
    let all = Arc::new(Mutex::new(Vec::new()));
    let (tx, rx) = mpsc::channel();
    let seen = Arc::clone(&all);
    let sink: stderr::Sink = Box::new(move |line: &str| {
        seen.lock().unwrap().push(line.to_string());
        let _ = tx.send(line.to_string());
    });
    (sink, all, rx)
}

fn spawn(folder: &Folder, version: &str, stderr: stderr::Sink) -> Spawn {
    Spawn {
        binary: binary(),
        models: folder.0.join("models"),
        args: vec!["--test-script".into(), folder.0.join("script.json").into()],
        env: vec![],
        version: version.into(),
        stats: true,
        grace: GRACE,
        stderr,
        clock: Arc::new(RealClock::new()),
        ready_within: READY_WITHIN,
    }
}

fn start(folder: &Folder) -> Worker {
    let (sink, _, _) = lines();
    Worker::start(
        &Supervisor::new().unwrap(),
        spawn(folder, env!("CARGO_PKG_VERSION"), sink),
    )
    .unwrap()
}

fn model(folder: &Folder) -> earful::transcribe::OpenModel {
    CheckedFile::unchecked(folder.0.join("model.bin"))
        .open()
        .unwrap()
}

fn begin() -> Begin {
    Begin {
        job: 0,
        mode: Mode::Whole,
        language: None,
        prompt: None,
        vad: false,
    }
}

/// Waits for a stderr (or log) line that holds `text`, up to the hang ceiling.
fn until(rx: &mpsc::Receiver<String>, text: &str) {
    loop {
        match rx.recv_timeout(hang::HANG) {
            Ok(line) if line.contains(text) => return,
            Ok(_) => {}
            Err(e) => panic!("no line with {text:?}: {e}"),
        }
    }
}

/// What the thread `handle` returns, up to the hang ceiling.
fn joined<T: Send + 'static>(handle: std::thread::JoinHandle<T>) -> T {
    hang::within("the call", move || handle.join().unwrap())
}

/// Waits until `count` deadlines in all were set on `clock`, up to the hang ceiling.
fn deadlines(clock: &Arc<FakeClock>, count: u64) {
    let clock = Arc::clone(clock);
    hang::within("the deadline", move || clock.wait_deadlines(count));
}

fn ended(error: &WorkerError) -> bool {
    match error {
        WorkerError::Violation(Violation::Frame(FrameError::Closed)) => true,
        WorkerError::Violation(Violation::Frame(FrameError::Io(e))) => {
            e.kind() == std::io::ErrorKind::ConnectionReset
        }
        _ => false,
    }
}

#[test]
fn a_worker_starts_into_a_models_folder_it_creates_and_reports_its_version() {
    let f = folder("start", "{}");
    assert!(!f.0.join("models").exists());
    let w = start(&f);
    assert!(
        f.0.join("models").is_dir(),
        "the models folder was created first"
    );
    assert_eq!(w.ready().version, env!("CARGO_PKG_VERSION"));
    let (status, killed) = w.shutdown();
    assert!(status.unwrap().success());
    assert!(!killed, "it exited by itself");
}

#[test]
fn a_worker_of_another_version_is_refused() {
    let f = folder("version", "{}");
    let (sink, _, _) = lines();
    let refused = Worker::start(&Supervisor::new().unwrap(), spawn(&f, "0.0.0-other", sink)).err();
    assert!(
        matches!(
            refused,
            Some(WorkerError::Violation(Violation::Version { .. }))
        ),
        "{refused:?}"
    );
}

#[test]
fn a_model_loads_with_its_open_file_and_a_job_gets_its_text() {
    let f = folder("job", "{}");
    let mut w = start(&f);
    let model = model(&f);
    for _ in 0..2 {
        let loaded = w
            .load(Role::Whisper, &model, None, 1, load_within(0))
            .unwrap();
        assert_eq!(loaded.file, earful::worker::key(model.id()));
    }
    for _ in 0..2 {
        let results = w
            .run(
                begin(),
                &[0; 1600],
                &CancelToken::new(),
                job_within(0, Path::new("ggml-base.bin")),
            )
            .unwrap();
        let [SegmentResult::Speech(segment)] = &results[..] else {
            panic!("{results:?}")
        };
        assert_eq!(segment.pieces[0].text, "hello");
    }
    assert!(w.shutdown().0.unwrap().success());
}

#[test]
fn a_cancel_ends_a_held_job() {
    let f = folder("cancel", "{}");
    std::fs::remove_file(f.0.join("open")).unwrap();
    let mut w = start(&f);
    let cancel = CancelToken::new();
    cancel.cancel();
    assert!(matches!(
        w.run(
            begin(),
            &[0; 160],
            &cancel,
            job_within(0, Path::new("ggml-base.bin"))
        ),
        Err(WorkerError::Cancelled)
    ));
    // The worker is still usable.
    std::fs::write(f.0.join("open"), "").unwrap();
    assert!(
        w.run(
            begin(),
            &[0; 160],
            &CancelToken::new(),
            job_within(0, Path::new("ggml-base.bin"))
        )
        .is_ok()
    );
}

#[test]
fn a_crash_or_an_early_exit_ends_the_worker() {
    for (name, cue) in [
        ("abort", r#"{"faults": [{"at": "run", "fault": "abort"}]}"#),
        ("exit", r#"{"faults": [{"at": "run", "fault": "exit"}]}"#),
    ] {
        let f = folder(name, cue);
        let mut w = start(&f);
        let error = w
            .run(
                begin(),
                &[0; 160],
                &CancelToken::new(),
                job_within(0, Path::new("ggml-base.bin")),
            )
            .unwrap_err();
        assert!(ended(&error), "{name}: {error:?}");
    }
}

#[test]
fn a_malformed_or_oversized_reply_stops_the_worker() {
    let f = folder(
        "malformed",
        r#"{"faults": [{"at": "load", "fault": "malformed_reply"}]}"#,
    );
    let mut w = start(&f);
    let error = w
        .load(Role::Whisper, &model(&f), None, 1, load_within(0))
        .unwrap_err();
    assert!(
        matches!(error, WorkerError::Violation(Violation::Message(_))),
        "{error:?}"
    );

    let f = folder(
        "oversized",
        r#"{"faults": [{"at": "start", "fault": "oversized_reply"}]}"#,
    );
    let (sink, _, _) = lines();
    let error = Worker::start(
        &Supervisor::new().unwrap(),
        spawn(&f, env!("CARGO_PKG_VERSION"), sink),
    )
    .err()
    .unwrap();
    assert!(
        matches!(
            error,
            WorkerError::Violation(Violation::Frame(FrameError::TooLong { .. }))
        ),
        "{error:?}"
    );
}

#[test]
fn the_stderr_flood_is_cut_and_cleaned() {
    let f = folder(
        "stderr",
        r#"{"faults": [{"at": "start", "fault": "stderr_escapes"}, {"at": "start", "fault": "stderr_flood"}]}"#,
    );
    let (sink, all, rx) = lines();
    let w = Worker::start(
        &Supervisor::new().unwrap(),
        spawn(&f, env!("CARGO_PKG_VERSION"), sink),
    )
    .unwrap();
    assert!(w.shutdown().0.unwrap().success());
    // The count of the dropped lines comes last, when the worker's stderr ends.
    until(&rx, "lines dropped)");
    let all = all.lock().unwrap();
    for line in all.iter() {
        assert!(line.starts_with("earful-transcribe: "), "{line:?}");
        assert!(
            line.len() <= "earful-transcribe: ".len() + stderr::MAX_LINE,
            "{} bytes",
            line.len()
        );
        assert!(!line.chars().any(char::is_control), "{line:?}");
    }
    assert!(
        all.iter().any(|l| l.contains("31mred")),
        "the escapes' text, without ESC"
    );
    // 4100 flood lines cannot all pass at 20 a second.
    assert!(all.len() < 4100, "{} lines", all.len());
}

#[test]
fn a_worker_that_ignores_shutdown_is_killed_after_the_grace() {
    let f = folder(
        "shutdown",
        r#"{"faults": [{"at": "shutdown", "fault": "hang"}]}"#,
    );
    let (sink, _, rx) = lines();
    let mut w = Worker::start(
        &Supervisor::new().unwrap(),
        spawn(&f, env!("CARGO_PKG_VERSION"), sink),
    )
    .unwrap();
    w.request_shutdown().unwrap();
    // It has read `shutdown` and hangs: only now does the grace start.
    until(&rx, "test fault: hang at shutdown");
    let (status, killed) = w.shutdown();
    assert!(killed);
    assert_eq!(status.unwrap().signal(), Some(9), "SIGKILL");
}

#[test]
fn a_slow_start_is_waited_for() {
    let f = folder("slow", r#"{"start_until": "go"}"#);
    let (sink, _, rx) = lines();
    let s = spawn(&f, env!("CARGO_PKG_VERSION"), sink);
    let gate = f.0.join("go");
    let opener = std::thread::spawn(move || {
        until(&rx, "waiting for");
        std::fs::write(gate, "").unwrap();
    });
    let w = Worker::start(&Supervisor::new().unwrap(), s).unwrap();
    joined(opener);
    assert!(w.shutdown().0.unwrap().success());
}

#[test]
fn a_model_written_to_while_it_loads_is_refused_and_ends_the_worker() {
    let f = folder("changed", "{}");
    let mut w = start(&f);
    let model = model(&f);
    // Written in place after it was opened and before the worker's reply: what the worker read may not be what was
    // checked.
    std::fs::OpenOptions::new()
        .append(true)
        .open(f.0.join("model.bin"))
        .and_then(|mut file| std::io::Write::write_all(&mut file, b" more"))
        .unwrap();
    assert!(matches!(
        w.load(Role::Whisper, &model, None, 1, load_within(0)),
        Err(WorkerError::Changed)
    ));
    // It parsed bytes nobody checked, so it is gone: the next request finds no worker.
    let error = w
        .run(
            begin(),
            &[0; 160],
            &CancelToken::new(),
            job_within(0, Path::new("ggml-base.bin")),
        )
        .unwrap_err();
    assert!(
        matches!(error, WorkerError::Write(_) | WorkerError::Violation(_)),
        "{error:?}"
    );
    let (_, killed) = w.shutdown();
    assert!(killed);
}

#[test]
fn a_job_over_the_limit_is_refused_before_anything_is_sent() {
    let f = folder("too-long", "{}");
    let mut w = start(&f);
    let samples = vec![0i16; earful_engine_ipc::audio::MAX_JOB_SAMPLES as usize];
    let error = w
        .run(
            begin(),
            &samples,
            &CancelToken::new(),
            job_within(0, Path::new("ggml-base.bin")),
        )
        .unwrap_err();
    assert!(matches!(error, WorkerError::Misuse(_)), "{error:?}");
    // Nothing of it reached the worker, which still runs a job.
    let results = w
        .run(
            begin(),
            &[0; 160],
            &CancelToken::new(),
            job_within(0, Path::new("ggml-base.bin")),
        )
        .unwrap();
    assert_eq!(results.len(), 1);
    let (status, killed) = w.shutdown();
    assert!(status.unwrap().success());
    assert!(!killed);
}

#[test]
fn a_worker_that_was_asked_to_leave_takes_no_more_requests() {
    let f = folder("leaving", "{}");
    let mut w = start(&f);
    w.request_shutdown().unwrap();
    let error = w
        .run(
            begin(),
            &[0; 160],
            &CancelToken::new(),
            job_within(0, Path::new("ggml-base.bin")),
        )
        .unwrap_err();
    assert!(matches!(error, WorkerError::Misuse(_)), "{error:?}");
    let error = w
        .load(Role::Whisper, &model(&f), None, 1, load_within(0))
        .unwrap_err();
    assert!(matches!(error, WorkerError::Misuse(_)), "{error:?}");
    let (status, killed) = w.shutdown();
    assert!(status.unwrap().success());
    assert!(!killed);
}

/// The setup of a transcriber over the test-mode worker of `f`'s script, on `clock`; the workers' stderr lines.
fn setup(f: &Folder, policy: Policy, clock: Arc<dyn Clock>) -> (Setup, mpsc::Receiver<String>) {
    let (tx, rx) = mpsc::channel();
    let tx = Mutex::new(tx);
    let lines: Lines = Arc::new(move |line: &str| {
        let _ = tx.lock().unwrap().send(line.to_string());
    });
    let setup = Setup {
        builds: Ok(Builds::cpu_only(Build::new(
            binary(),
            vec!["--test-script".into(), f.0.join("script.json").into()],
        ))),
        // The test's folder, which holds its model: every model must be beneath the models folder (task 4.7).
        models: f.0.to_path_buf(),
        version: env!("CARGO_PKG_VERSION").into(),
        policy,
        clock,
        log: lines,
        threads: None,
    };
    (setup, rx)
}

/// The service's transcriber over the test-mode worker of `f`'s script.
fn transcriber(f: &Folder, policy: Policy) -> WorkerTranscriber {
    WorkerTranscriber::new(setup(f, policy, Arc::new(RealClock::new())).0).unwrap()
}

/// [`transcriber`] on a fake clock, with its workers' stderr lines.
fn on_fake_clock(
    f: &Folder,
    policy: Policy,
) -> (
    Arc<WorkerTranscriber>,
    Arc<FakeClock>,
    mpsc::Receiver<String>,
) {
    let clock = Arc::new(FakeClock::new());
    let (setup, rx) = setup(f, policy, Arc::clone(&clock) as Arc<dyn Clock>);
    (Arc::new(WorkerTranscriber::new(setup).unwrap()), clock, rx)
}

/// `request` transcribed on a thread of its own.
fn in_thread(
    t: &Arc<WorkerTranscriber>,
    request: Request,
) -> std::thread::JoinHandle<Result<Transcript, TranscribeError>> {
    let t = Arc::clone(t);
    std::thread::spawn(move || t.transcribe(request))
}

/// Waits until our child `pid` has exited, every thread of it, without reaping it.
fn until_ended(pid: u32) {
    use rustix::process::{Pid, WaitId, WaitIdOptions, waitid};
    let pid = Pid::from_raw(i32::try_from(pid).unwrap()).unwrap();
    hang::within("the worker's exit", move || {
        waitid(
            WaitId::Pid(pid),
            WaitIdOptions::EXITED | WaitIdOptions::NOWAIT,
        )
        .unwrap()
    });
}

/// Waits until process `pid` is gone, reaped by its parent.
fn until_gone(pid: u32) {
    assert!(
        hang::wait(|| !Path::new(&format!("/proc/{pid}")).exists()),
        "worker {pid} is still there"
    );
}

fn signal(pid: u32, signal: rustix::process::Signal) {
    let pid = rustix::process::Pid::from_raw(i32::try_from(pid).unwrap()).unwrap();
    rustix::process::kill_process(pid, signal).unwrap();
}

/// A second of bursts of tone with pauses: sound, as the energy gate hears it (steady tone is not).
fn tone() -> Vec<f32> {
    (0..16_000)
        .map(|i| {
            if (i / 2400) % 2 == 1 {
                0.2 * (i as f32 * 0.09).sin()
            } else {
                0.0
            }
        })
        .collect()
}

fn request(f: &Folder, audio: Vec<f32>) -> Request {
    Request {
        model: CheckedFile::unchecked(f.0.join("model.bin")),
        audio,
        language: Language::Auto,
        vocabulary: vec![],
        vad: Vad::Off,
        cancel: CancelToken::new(),
    }
}

fn text(result: Result<Transcript, TranscribeError>) -> String {
    match result {
        Ok(Transcript::Text(text)) => text,
        other => panic!("{other:?}"),
    }
}

#[test]
fn the_model_is_loaded_once_across_dictations() {
    let f = folder("once", "{}");
    let t = transcriber(&f, Policy::Engine);
    // The preload at a dictation's start sends it; the dictations after find it in the same worker.
    t.preload(&CheckedFile::unchecked(f.0.join("model.bin")));
    for _ in 0..3 {
        assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    }
    assert_eq!((t.starts(), t.loads()), (1, 1));
}

#[test]
fn silence_never_reaches_the_worker() {
    let f = folder("gate", "{}");
    let t = transcriber(&f, Policy::Engine);
    assert_eq!(
        t.transcribe(request(&f, vec![0.0; 16_000])),
        Ok(Transcript::NoSpeech)
    );
    assert_eq!(t.starts(), 0, "the energy gate decided before any worker");
}

#[test]
fn a_missing_voice_activity_model_is_a_load_error() {
    let f = folder("novad", "{}");
    let t = transcriber(&f, Policy::Engine);
    let mut r = request(&f, tone());
    r.vad = Vad::File(CheckedFile::unchecked(f.0.join("ggml-silero.bin")));
    let error = t.transcribe(r).unwrap_err();
    assert!(
        error
            .to_string()
            .ends_with("the voice activity model is not installed; install a model to add it"),
        "{error}"
    );
}

#[test]
fn an_unknown_language_is_refused_before_the_job() {
    let f = folder("language", "{}");
    let t = transcriber(&f, Policy::Engine);
    let mut r = request(&f, tone());
    r.language = Language::Code("xx".into());
    assert_eq!(
        t.transcribe(r),
        Err(TranscribeError::Inference("unknown language \"xx\"".into()))
    );
}

#[test]
fn the_scripted_worker_gives_the_scripts_results_and_a_crash_starts_another() {
    let f = folder(
        "scripted",
        r#"{"faults": [{"at": "run", "fault": "abort", "unless": "crashed-once"}]}"#,
    );
    let t = transcriber(&f, Policy::Scripted);
    // Test mode loads no model and keeps no energy gate: silence still gets the script's text.
    let error = t.transcribe(request(&f, vec![0.0; 160])).unwrap_err();
    assert!(
        error.to_string().contains("the speech engine stopped"),
        "{error}"
    );
    // The person reads one plain sentence; the chain is the log's (#243 follow-up).
    assert_eq!(error.detail(), "the speech engine stopped unexpectedly");
    std::fs::write(f.0.join("crashed-once"), "").unwrap();
    assert_eq!(text(t.transcribe(request(&f, vec![0.0; 160]))), "hello");
    assert_eq!(text(t.transcribe(request(&f, vec![]))), "hello");
    assert_eq!((t.starts(), t.loads()), (2, 0));
}

#[test]
fn a_cancel_reaches_a_job_in_the_worker() {
    // The fault writes its line when the job runs in the worker, and lets it go on to its closed gate.
    let f = folder(
        "held",
        r#"{"faults": [{"at": "run", "fault": "stderr_escapes"}]}"#,
    );
    std::fs::remove_file(f.0.join("open")).unwrap();
    let (setup, rx) = setup(&f, Policy::Scripted, Arc::new(RealClock::new()));
    let t = Arc::new(WorkerTranscriber::new(setup).unwrap());
    let r = request(&f, vec![0.0; 160]);
    let token = r.cancel.clone();
    let job = in_thread(&t, r);
    until(&rx, "test fault: stderr_escapes at run");
    token.cancel();
    assert_eq!(joined(job), Err(TranscribeError::Cancelled));
    // The worker answered the cancel, so it was not killed: the next job runs in it.
    std::fs::write(f.0.join("open"), "").unwrap();
    assert_eq!(text(t.transcribe(request(&f, vec![0.0; 160]))), "hello");
    assert_eq!(t.starts(), 1);
}

#[test]
fn a_missing_worker_fails_each_request_with_its_name() {
    let f = folder("missing", "{}");
    let (setup, _) = setup(&f, Policy::Scripted, Arc::new(RealClock::new()));
    let t = WorkerTranscriber::new(Setup {
        builds: Err("earful-transcribe is missing (looked for /x)".into()),
        ..setup
    })
    .unwrap();
    // A broken install (isolate-speech-engine design 10a): the dictation ends with error_internal.
    assert_eq!(
        t.transcribe(request(&f, tone())),
        Err(TranscribeError::Install(
            "earful-transcribe is missing (looked for /x)".into()
        ))
    );
}

/// The service's transcriber over the worker file `binary`, unpinned, with no arguments.
fn transcriber_of(f: &Folder, binary: &std::path::Path) -> WorkerTranscriber {
    let (setup, _) = setup(f, Policy::Scripted, Arc::new(RealClock::new()));
    WorkerTranscriber::new(Setup {
        builds: Ok(Builds::cpu_only(Build::new(binary.to_path_buf(), vec![]))),
        ..setup
    })
    .unwrap()
}

/// Writes the shell script `body` as `name` in `f`, from a child process (a file written here could be inherited
/// open by a child another test forks meanwhile, and then not run: ETXTBSY), with `mode`.
fn script_file(f: &Folder, name: &str, body: &str, mode: &str) -> std::path::PathBuf {
    let path = f.0.join(name);
    let status = std::process::Command::new("sh")
        .args([
            "-c",
            "printf '#!/bin/sh\\n%s\\n' \"$2\" > \"$1\" && chmod \"$3\" \"$1\"",
            "sh",
        ])
        .arg(&path)
        .arg(body)
        .arg(mode)
        .status()
        .unwrap();
    assert!(status.success());
    path
}

#[test]
fn a_worker_that_stops_before_ready_is_judged_by_its_own_words_as_version_does() {
    // isolate-speech-engine design 10a (#234, #236 reviews): only the worker's own refusal line, SIGILL or a system
    // that will not execute it means it cannot run here (reinstalling cannot help); anything else is a broken install.
    let f = folder("stops-before-ready", "{}");
    let refuses = script_file(
        &f,
        "refuses",
        "echo 'earful-transcribe: refusing to run: seccomp is missing' >&2; exit 1",
        "755",
    );
    match transcriber_of(&f, &refuses).transcribe(request(&f, tone())) {
        Err(TranscribeError::Unavailable(why)) => {
            assert!(why.contains("refusing to run: seccomp is missing"), "{why}");
        }
        other => panic!("{other:?}"),
    }
    let other = script_file(&f, "other", "echo nope >&2; exit 1", "755");
    match transcriber_of(&f, &other).transcribe(request(&f, tone())) {
        Err(TranscribeError::Install(why)) => {
            assert!(
                why.ends_with("stopped before it was ready: it exits 1: nope"),
                "{why}"
            );
        }
        other => panic!("{other:?}"),
    }
    let not_executable = script_file(&f, "not-executable", "exit 0", "644");
    match transcriber_of(&f, &not_executable).transcribe(request(&f, tone())) {
        Err(TranscribeError::Unavailable(why)) => assert!(why.contains("noexec"), "{why}"),
        other => panic!("{other:?}"),
    }
    // The test worker's crash at its start: a signal, not its refusal.
    let crashes = folder(
        "crashes-before-ready",
        r#"{"faults": [{"at": "start", "fault": "abort"}]}"#,
    );
    match transcriber(&crashes, Policy::Scripted).transcribe(request(&crashes, tone())) {
        Err(TranscribeError::Install(why)) => {
            assert!(
                why.contains("stopped before it was ready: it ends by a signal"),
                "{why}"
            );
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_scripted_text_keeps_its_line_breaks() {
    // Journeys script line breaks to show Earful joining lines; the reply carries a line a piece.
    let dir = Scratch::new("earful-client-lines");
    std::fs::write(
        dir.join("script.json"),
        r#"{"version": 1, "transcripts": [{"result": "text", "text": "one\ntwo"}]}"#,
    )
    .unwrap();
    let f = Folder(dir);
    let t = transcriber(&f, Policy::Scripted);
    assert_eq!(text(t.transcribe(request(&f, vec![0.0; 160]))), "one\ntwo");
}

/// A worker started on `clock` on a thread of its own, so the test can pass its `ready` deadline.
fn start_on(
    f: &Folder,
    clock: &Arc<FakeClock>,
) -> (
    std::thread::JoinHandle<Result<Worker, WorkerError>>,
    mpsc::Receiver<String>,
) {
    let (sink, _, rx) = lines();
    let s = Spawn {
        clock: Arc::clone(clock) as Arc<dyn Clock>,
        ..spawn(f, env!("CARGO_PKG_VERSION"), sink)
    };
    (
        std::thread::spawn(move || Worker::start(&Supervisor::new().unwrap(), s)),
        rx,
    )
}

#[test]
fn a_worker_that_never_gets_ready_is_killed_at_its_deadline() {
    let f = folder(
        "ready-deadline",
        r#"{"faults": [{"at": "start", "fault": "hang"}]}"#,
    );
    let clock = Arc::new(FakeClock::new());
    let (started, rx) = start_on(&f, &clock);
    until(&rx, "test fault: hang at start");
    deadlines(&clock, 1);
    clock.advance(READY_WITHIN);
    let error = joined(started).err().unwrap();
    assert!(
        matches!(error, WorkerError::TimedOut(Stage::Start)),
        "{error:?}"
    );
}

#[test]
fn a_load_or_a_job_past_its_deadline_kills_the_worker() {
    for (step, within) in [
        ("load", load_within(10)),
        ("run", job_within(160, Path::new("ggml-base.bin"))),
    ] {
        let f = folder(
            step,
            &format!(r#"{{"faults": [{{"at": "{step}", "fault": "hang"}}]}}"#),
        );
        let clock = Arc::new(FakeClock::new());
        let (started, rx) = start_on(&f, &clock);
        let mut w = joined(started).unwrap();
        let model = model(&f);
        let job = std::thread::spawn(move || {
            let error = if step == "load" {
                w.load(Role::Whisper, &model, None, 1, within).err()
            } else {
                w.run(begin(), &[0; 160], &CancelToken::new(), within).err()
            };
            (error, w.killed())
        });
        until(&rx, &format!("test fault: hang at {step}"));
        // `ready`'s deadline, then this request's.
        deadlines(&clock, 2);
        clock.advance(within);
        let (error, killed) = joined(job);
        let what = if step == "load" {
            Stage::Load
        } else {
            Stage::Job
        };
        assert!(
            matches!(error, Some(WorkerError::TimedOut(w)) if w == what),
            "{step}: {error:?}"
        );
        assert!(killed, "{step}");
    }
}

#[test]
fn a_job_ends_at_its_deadline_however_slowly_the_worker_reads() {
    // A stopped worker is the slowest reader: the write timeout restarts with each `write(2)` that makes progress,
    // so only the job's deadline, set before the audio is sent, bounds a reader that is merely slow. The grace here
    // is one no test reaches, so the write timeout cannot end the job first.
    // timing: a write timeout and grace that never pass in a test, so only the fake clock's deadline ends the job
    const NEVER: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
    let f = folder("slow-reader", "{}");
    let clock = Arc::new(FakeClock::new());
    let (sink, _, _) = lines();
    let s = Spawn {
        clock: Arc::clone(&clock) as Arc<dyn Clock>,
        grace: NEVER,
        ..spawn(&f, env!("CARGO_PKG_VERSION"), sink)
    };
    let mut w = Worker::start(&Supervisor::new().unwrap(), s).unwrap();
    signal(w.pid(), rustix::process::Signal::STOP);
    // Far more than the socket holds: the writer is stuck in `write(2)`.
    let samples = vec![0i16; 16 * earful_engine_ipc::audio::MAX_SAMPLES];
    let within = job_within(samples.len(), Path::new("ggml-base.bin"));
    let job = std::thread::spawn(move || {
        let error = w.run(begin(), &samples, &CancelToken::new(), within).err();
        (error, w.killed())
    });
    deadlines(&clock, 2);
    clock.advance(within);
    let (error, killed) = joined(job);
    assert!(
        matches!(error, Some(WorkerError::TimedOut(Stage::Job))),
        "{error:?}"
    );
    assert!(killed);
}

#[test]
fn a_cancel_ends_the_dictation_at_once_and_a_worker_that_ignores_it_is_killed_after_the_grace() {
    let f = folder(
        "cancel-hang",
        r#"{"faults": [{"at": "run", "fault": "hang", "unless": "go-on"}]}"#,
    );
    let (t, clock, rx) = on_fake_clock(&f, Policy::Scripted);
    let r = request(&f, vec![0.0; 160]);
    let token = r.cancel.clone();
    let job = in_thread(&t, r);
    until(&rx, "test fault: hang at run");
    let pid = t.last_pid().unwrap();
    token.cancel();
    // At once: the fake clock has not moved.
    assert_eq!(joined(job), Err(TranscribeError::Cancelled));
    // `ready`'s deadline, the job's, and the grace after the cancel.
    deadlines(&clock, 3);
    clock.advance(GRACE);
    until_gone(pid);
    std::fs::write(f.0.join("go-on"), "").unwrap();
    assert_eq!(text(t.transcribe(request(&f, vec![0.0; 160]))), "hello");
    assert_eq!(t.starts(), 2, "a new worker");
}

#[test]
fn a_worker_that_died_while_idle_is_replaced_and_sent_the_model_again() {
    let f = folder("idle-death", "{}");
    let (setup, rx) = setup(&f, Policy::Engine, Arc::new(RealClock::new()));
    let t = WorkerTranscriber::new(setup).unwrap();
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    let pid = t.last_pid().unwrap();
    signal(pid, rustix::process::Signal::KILL);
    until_ended(pid);
    // Not failed by the dead worker: a new one takes it, and is sent the model the dead one held.
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert_eq!((t.starts(), t.loads()), (2, 2));
    until(&rx, "stopped while idle (signal: 9");
}

#[test]
fn a_preload_replaces_a_worker_that_died_while_idle() {
    let f = folder("idle-preload", "{}");
    let t = transcriber(&f, Policy::Engine);
    let model = CheckedFile::unchecked(f.0.join("model.bin"));
    t.preload(&model);
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    let pid = t.last_pid().unwrap();
    signal(pid, rustix::process::Signal::KILL);
    until_ended(pid);
    t.preload(&model);
    // The preload itself replaced the worker and sent the model, before any request.
    assert!(hang::wait(|| t.loads() == 2), "the preload sent no model");
    assert_eq!(t.starts(), 2);
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert_eq!((t.starts(), t.loads()), (2, 2));
}

#[test]
fn a_dictation_cancelled_while_its_worker_starts_sends_it_nothing() {
    let dir = Scratch::new("earful-client-cancel-start");
    std::fs::write(
        dir.join("script.json"),
        r#"{"version": 1, "transcripts": [{"result": "text", "text": "first"}, {"result": "text", "text": "second"}], "worker": {"start_until": "go"}}"#,
    )
    .unwrap();
    let f = Folder(dir);
    let (setup, rx) = setup(&f, Policy::Scripted, Arc::new(RealClock::new()));
    let t = Arc::new(WorkerTranscriber::new(setup).unwrap());
    let r = request(&f, vec![0.0; 160]);
    let token = r.cancel.clone();
    let job = in_thread(&t, r);
    until(&rx, "test start: waiting for");
    token.cancel();
    assert_eq!(joined(job), Err(TranscribeError::Cancelled));
    std::fs::write(f.0.join("go"), "").unwrap();
    // The cancelled one's job never reached the worker, so the next one gets the script's first result.
    assert_eq!(
        text(joined(in_thread(&t, request(&f, vec![0.0; 160])))),
        "first"
    );
    assert_eq!(t.starts(), 1);
}

#[test]
fn an_idle_death_counts_as_a_crash_in_a_row() {
    let f = folder(
        "idle-in-a-row",
        r#"{"faults": [{"at": "run", "fault": "abort", "unless": "fixed"}]}"#,
    );
    std::fs::write(f.0.join("fixed"), "").unwrap();
    let (t, clock, rx) = on_fake_clock(&f, Policy::Scripted);
    assert_eq!(text(t.transcribe(request(&f, vec![0.0; 160]))), "hello");
    std::fs::remove_file(f.0.join("fixed")).unwrap();
    let pid = t.last_pid().unwrap();
    signal(pid, rustix::process::Signal::KILL);
    until_ended(pid);
    // The idle death, then a crash: two in a row, so the next start waits.
    let error = joined(in_thread(&t, request(&f, vec![0.0; 160]))).unwrap_err();
    assert!(error.to_string().contains("stopped"), "{error}");
    std::fs::write(f.0.join("fixed"), "").unwrap();
    let job = in_thread(&t, request(&f, vec![0.0; 160]));
    until(&rx, "starts again in 1 s");
    clock.advance(backoff(2));
    assert_eq!(text(joined(job)), "hello");
}

#[test]
fn a_finished_job_resets_the_backoff_and_the_models_charges() {
    let f = folder(
        "reset",
        r#"{"faults": [{"at": "run", "fault": "abort", "unless": "fixed"}]}"#,
    );
    let (t, clock, _) = on_fake_clock(&f, Policy::Engine);
    let crash = |n: u32| {
        let error = joined(in_thread(&t, request(&f, tone()))).unwrap_err();
        assert!(
            error.to_string().contains("the speech engine stopped"),
            "{n}: {error}"
        );
    };
    // Two crashes in a row back off; the test moves the clock past it.
    crash(1);
    crash(2);
    clock.advance(backoff(2));
    std::fs::write(f.0.join("fixed"), "").unwrap();
    assert!(text(joined(in_thread(&t, request(&f, tone())))).contains("hello"));
    std::fs::remove_file(f.0.join("fixed")).unwrap();
    // The finished job reset both: one crash does not back off (the clock stands still), and two more charges
    // are not yet three.
    crash(3);
    crash(4);
    clock.advance(backoff(2));
    crash(5);
    // The third crash ran in the worker of the finished job.
    assert_eq!(t.starts(), 5, "the model was never refused");
}

#[test]
fn a_cancel_does_not_extend_a_sooner_job_deadline() {
    let f = folder(
        "cancel-late",
        r#"{"faults": [{"at": "run", "fault": "hang"}]}"#,
    );
    let (t, clock, rx) = on_fake_clock(&f, Policy::Scripted);
    let r = request(&f, vec![0.0; 160]);
    let token = r.cancel.clone();
    let job = in_thread(&t, r);
    until(&rx, "test fault: hang at run");
    let pid = t.last_pid().unwrap();
    // `ready`'s deadline and the job's; the scripted job's is far past the grace.
    deadlines(&clock, 2);
    let left = GRACE / 5;
    clock.advance(earful::worker::SCRIPTED_WITHIN - left);
    token.cancel();
    assert_eq!(joined(job), Err(TranscribeError::Cancelled));
    // The grace after the cancel is set, and ends after the job's deadline, which still holds.
    deadlines(&clock, 3);
    clock.advance(left);
    until_gone(pid);
}

#[test]
fn a_dictation_cancelled_during_the_backoff_starts_no_worker() {
    let f = folder(
        "cancel-backoff",
        r#"{"faults": [{"at": "run", "fault": "abort", "unless": "fixed"}]}"#,
    );
    let (t, clock, rx) = on_fake_clock(&f, Policy::Scripted);
    for _ in 0..2 {
        assert!(joined(in_thread(&t, request(&f, vec![0.0; 160]))).is_err());
    }
    let r = request(&f, vec![0.0; 160]);
    let token = r.cancel.clone();
    let job = in_thread(&t, r);
    until(&rx, "starts again in 1 s");
    token.cancel();
    assert_eq!(joined(job), Err(TranscribeError::Cancelled));
    // The owner let the cancelled one go without waiting out the backoff (the clock stands still): the next
    // dictation waits for it in its turn.
    std::fs::write(f.0.join("fixed"), "").unwrap();
    let job = in_thread(&t, request(&f, vec![0.0; 160]));
    until(&rx, "starts again in 1 s");
    clock.advance(backoff(2));
    assert_eq!(text(joined(job)), "hello");
    assert_eq!(t.starts(), 3, "none for the cancelled one");
}

#[test]
fn three_crashes_in_a_row_refuse_the_model_until_its_file_changes() {
    let f = folder(
        "charges",
        r#"{"faults": [{"at": "run", "fault": "abort", "unless": "fixed"}]}"#,
    );
    let (t, clock, _) = on_fake_clock(&f, Policy::Engine);
    for crash in 1..=3 {
        // After two crashes in a row the next start waits; the test moves the clock past it.
        clock.advance(backoff(crash - 1));
        let error = t.transcribe(request(&f, tone())).unwrap_err();
        assert!(
            error.to_string().contains("the speech engine stopped"),
            "{crash}: {error}"
        );
    }
    clock.advance(backoff(3));
    let error = t.transcribe(request(&f, tone())).unwrap_err();
    assert!(
        matches!(&error, TranscribeError::Load { message, .. } if message.contains("choose another model")),
        "{error}"
    );
    assert_eq!(
        error.detail(),
        "the speech engine stopped three times in a row with this model; choose another model in Voice: settings"
    );
    assert_eq!(t.starts(), 3, "no worker loads it");
    // A reinstall is a new file: it loads again.
    std::fs::write(f.0.join("fixed"), "").unwrap();
    std::fs::write(f.0.join("model.bin.new"), b"lmgg model").unwrap();
    std::fs::rename(f.0.join("model.bin.new"), f.0.join("model.bin")).unwrap();
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
}

#[test]
fn jobs_past_their_deadline_count_for_the_backoff_but_never_refuse_the_model() {
    let f = folder(
        "slow-not-broken",
        r#"{"faults": [{"at": "run", "fault": "hang", "unless": "fast"}]}"#,
    );
    let (t, clock, rx) = on_fake_clock(&f, Policy::Engine);
    for slow in 1..=3 {
        clock.advance(backoff(slow - 1));
        let job = in_thread(&t, request(&f, tone()));
        until(&rx, "test fault: hang at run");
        clock.advance(job_within(16_000, &f.0.join("model.bin")));
        let error = joined(job).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("the speech engine took too long to transcribe"),
            "{slow}: {error}"
        );
        assert_eq!(
            error.detail(),
            "the speech engine took too long and was stopped"
        );
    }
    std::fs::write(f.0.join("fast"), "").unwrap();
    clock.advance(backoff(3));
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert_eq!(t.starts(), 4);
}

#[test]
fn stopping_asks_the_worker_to_leave_and_kills_it_after_the_grace() {
    let f = folder(
        "stop",
        r#"{"faults": [{"at": "shutdown", "fault": "hang"}]}"#,
    );
    let (t, clock, rx) = on_fake_clock(&f, Policy::Scripted);
    assert_eq!(text(t.transcribe(request(&f, vec![0.0; 160]))), "hello");
    let pid = t.last_pid().unwrap();
    let set = clock.deadlines();
    let stop = std::thread::spawn(move || drop(Arc::into_inner(t)));
    until(&rx, "test fault: hang at shutdown");
    // The grace after `shutdown`.
    deadlines(&clock, set + 1);
    clock.advance(GRACE);
    joined(stop);
    until_gone(pid);
}

// The Vulkan build and its probe (task 4.3, design 8, 9), played by the test-mode worker: a second script whose
// `ready` lists a GPU, and whose loads onto it answer `vulkan`. Its text tells which worker ran.

/// A scripted GPU worker, as `ready` lists it.
const GPU: &str = r#"[{"kind": "vulkan", "name": "Vulkan0", "description": "Scripted GPU"}]"#;

/// `f` with a second script, `gpu.json`, for the GPU worker: `devices` in its `ready`, `worker` its other cues.
fn with_gpu(f: &Folder, devices: &str, worker: &str) {
    let worker = worker.trim_start_matches('{').trim_end_matches('}');
    let comma = if worker.trim().is_empty() { "" } else { "," };
    std::fs::write(
        f.0.join("gpu.json"),
        format!(
            r#"{{"version": 1, "transcripts": [{{"result": "text", "text": "on the gpu"}}], "worker": {{"devices": {devices}{comma}{worker}}}}}"#
        ),
    )
    .unwrap();
}

/// A transcriber over `f`'s two workers: the GPU one (with `gpu_args` before its script) tried first, its shader
/// cache under `f`; the CPU one's script says `hello`.
fn gpu_transcriber(
    f: &Folder,
    gpu_args: &[&str],
) -> (Arc<WorkerTranscriber>, mpsc::Receiver<String>, ShaderCache) {
    gpu_transcriber_on(f, gpu_args, Policy::Engine, Arc::new(RealClock::new()))
}

/// [`gpu_transcriber`] with `policy`'s deadlines on `clock`.
fn gpu_transcriber_on(
    f: &Folder,
    gpu_args: &[&str],
    policy: Policy,
    clock: Arc<dyn Clock>,
) -> (Arc<WorkerTranscriber>, mpsc::Receiver<String>, ShaderCache) {
    let (mut setup, rx) = setup(f, policy, clock);
    let cache = ShaderCache::new(&f.0.join("cache"), env!("CARGO_PKG_VERSION")).unwrap();
    let mut args: Vec<std::ffi::OsString> = gpu_args.iter().map(Into::into).collect();
    args.extend(["--test-script".into(), f.0.join("gpu.json").into()]);
    let mut gpu = Build::new(binary(), args);
    gpu.cache = Some(cache.clone());
    if let Ok(builds) = &mut setup.builds {
        builds.gpu = Some(gpu);
    }
    (Arc::new(WorkerTranscriber::new(setup).unwrap()), rx, cache)
}

/// Waits for a log line that holds `text`, and returns it.
fn line_with(rx: &mpsc::Receiver<String>, text: &str) -> String {
    loop {
        match rx.recv_timeout(hang::HANG) {
            Ok(line) if line.contains(text) => return line,
            Ok(_) => {}
            Err(e) => panic!("no line with {text:?}: {e}"),
        }
    }
}

#[test]
fn a_gpu_worker_whose_ready_has_landlock_and_a_gpu_stays_the_worker() {
    let f = folder("gpu-kept", "{}");
    with_gpu(&f, GPU, "{}");
    let (t, rx, cache) = gpu_transcriber(&f, &[]);
    assert_eq!(t.on(), Backend::Cpu, "nothing started yet");
    assert_eq!(text(t.transcribe(request(&f, tone()))), "on the gpu");
    line_with(&rx, "whisper runs on the GPU (Scripted GPU)");
    // The model went onto the device: the scripted load answers `vulkan` only for a load that names one.
    assert_eq!(t.on(), Backend::Vulkan);
    assert_eq!(t.starts(), 1);
    assert!(cache.folder().is_dir(), "the cache folder was made first");
    assert_eq!(cache.model().as_deref(), Some("model.bin"));
}

#[test]
fn a_gpu_worker_without_landlock_or_a_gpu_gives_way_to_the_cpu_worker() {
    for (devices, args, why) in [
        (GPU, &["--landlock-abi", "0"][..], "runs only with Landlock"),
        (
            r#"[{"kind": "vulkan", "name": "Vulkan0", "description": "llvmpipe (LLVM 19)"}]"#,
            &[][..],
            "lists no GPU",
        ),
        ("[]", &[][..], "lists no GPU"),
    ] {
        let f = folder("gpu-probe", "{}");
        with_gpu(&f, devices, "{}");
        let (t, rx, _) = gpu_transcriber(&f, args);
        assert!(
            text(t.transcribe(request(&f, tone()))).contains("hello"),
            "{why}"
        );
        let line = line_with(&rx, why);
        assert!(line.contains("running on the CPU"), "{line}");
        assert_eq!(t.on(), Backend::Cpu);
        // For the rest of this service's life: a later start goes straight to the CPU worker.
        assert_eq!(t.starts(), 2, "the probe and the CPU worker");
        signal(t.last_pid().unwrap(), rustix::process::Signal::KILL);
        until_ended(t.last_pid().unwrap());
        assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
        assert_eq!(t.starts(), 3);
    }
}

#[test]
fn a_gpu_worker_that_fails_before_ready_clears_the_cache_and_the_cpu_worker_runs() {
    let f = folder("gpu-fails", "{}");
    with_gpu(
        &f,
        GPU,
        r#"{"faults": [{"at": "start", "fault": "abort"}]}"#,
    );
    let (t, rx, cache) = gpu_transcriber(&f, &[]);
    cache.prepare(false).unwrap();
    // The cache is this model's, so only the failure clears it.
    cache.set_model(Some("model.bin")).unwrap();
    std::fs::write(cache.folder().join("program"), "compiled").unwrap();
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    let line = line_with(&rx, "running on the CPU");
    assert!(
        line.starts_with("earful: info: "),
        "auto asked for no GPU: {line}"
    );
    assert!(
        !cache.folder().join("program").exists(),
        "the cache was cleared"
    );
    assert_eq!(t.on(), Backend::Cpu);
}

#[test]
fn a_gpu_crash_clears_the_cache() {
    let f = folder("gpu-crash", "{}");
    with_gpu(
        &f,
        GPU,
        r#"{"faults": [{"at": "run", "fault": "abort", "unless": "crashed"}]}"#,
    );
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    t.preload(&CheckedFile::unchecked(f.0.join("model.bin")));
    assert!(hang::wait(|| t.loads() == 1));
    std::fs::write(cache.folder().join("program"), "compiled").unwrap();
    // The dictation is retried on the CPU (design 9), so it does not fail.
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert!(!cache.folder().join("program").exists());
    assert_eq!(cache.model(), None);
}

#[test]
fn another_whisper_model_on_the_gpu_starts_a_worker_with_a_cleared_cache() {
    let f = folder("gpu-models", "{}");
    with_gpu(&f, GPU, "{}");
    std::fs::write(f.0.join("other.bin"), b"lmgg model").unwrap();
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    let model = CheckedFile::unchecked(f.0.join("model.bin"));
    t.preload(&model);
    assert!(hang::wait(|| t.loads() == 1));
    std::fs::write(cache.folder().join("program"), "for model.bin").unwrap();
    // The same model again: the same worker and cache.
    t.preload(&model);
    assert_eq!(text(t.transcribe(request(&f, tone()))), "on the gpu");
    assert_eq!(t.starts(), 1);
    assert!(cache.folder().join("program").exists());
    // Another one: a new worker, and nothing of the first model's programs.
    t.preload(&CheckedFile::unchecked(f.0.join("other.bin")));
    assert!(hang::wait(|| t.loads() == 2));
    assert_eq!(t.starts(), 2);
    assert!(!cache.folder().join("program").exists());
    assert_eq!(cache.model().as_deref(), Some("other.bin"));
}

#[test]
fn a_model_from_outside_the_catalogue_never_shares_the_gpu_cache() {
    let f = folder("gpu-person", "{}");
    with_gpu(&f, GPU, "{}");
    std::fs::write(f.0.join("theirs.bin"), b"lmgg model").unwrap();
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    t.preload(&CheckedFile::unchecked(f.0.join("model.bin")));
    assert!(hang::wait(|| t.loads() == 1));
    std::fs::write(cache.folder().join("program"), "for model.bin").unwrap();
    t.preload(&CheckedFile::unchecked(f.0.join("theirs.bin")).from_person());
    assert!(hang::wait(|| t.loads() == 2));
    assert!(
        !cache.folder().join("program").exists(),
        "cleared before it"
    );
    assert_eq!(
        cache.model(),
        None,
        "and matches no catalogue model after it"
    );
    std::fs::write(cache.folder().join("program"), "for theirs.bin").unwrap();
    // Back to the catalogue model: cleared again.
    t.preload(&CheckedFile::unchecked(f.0.join("model.bin")));
    assert!(hang::wait(|| t.loads() == 3));
    assert!(!cache.folder().join("program").exists());
    assert_eq!(t.starts(), 3);
}

#[test]
fn without_landlock_catalogue_models_run_with_a_warning_and_the_persons_are_refused() {
    let f = folder("no-landlock", "{}");
    std::fs::write(f.0.join("theirs.bin"), b"lmgg model").unwrap();
    let (mut setup, rx) = setup(&f, Policy::Engine, Arc::new(RealClock::new()));
    if let Ok(builds) = &mut setup.builds {
        builds
            .cpu
            .args
            .splice(0..0, ["--landlock-abi".into(), "0".into()]);
    }
    let t = WorkerTranscriber::new(setup).unwrap();
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    let line = line_with(&rx, "not confined");
    assert!(line.starts_with("earful: warning: "), "{line}");
    let mut theirs = request(&f, tone());
    theirs.model = CheckedFile::unchecked(f.0.join("theirs.bin")).from_person();
    let refused = t.transcribe(theirs);
    let Err(TranscribeError::Load { message, .. }) = &refused else {
        panic!("{refused:?}");
    };
    assert!(message.contains("Landlock"), "{message}");
    // The warning comes once per service, not for each worker it starts.
    signal(t.last_pid().unwrap(), rustix::process::Signal::KILL);
    until_ended(t.last_pid().unwrap());
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert_eq!(t.starts(), 2);
    assert!(rx.try_iter().all(|l| !l.contains("not confined")));
}

#[test]
fn with_landlock_a_persons_model_loads() {
    let f = folder("landlock-person", "{}");
    std::fs::write(f.0.join("theirs.bin"), b"lmgg model").unwrap();
    let t = transcriber(&f, Policy::Engine);
    let mut theirs = request(&f, tone());
    theirs.model = CheckedFile::unchecked(f.0.join("theirs.bin")).from_person();
    assert!(text(t.transcribe(theirs)).contains("hello"));
}

#[test]
fn a_model_outside_the_models_folder_is_refused_before_the_worker() {
    let f = folder("outside", "{}");
    let elsewhere = Scratch::new("earful-client-elsewhere");
    std::fs::write(elsewhere.join("model.bin"), b"lmgg model").unwrap();
    // A link in the models folder to a file elsewhere resolves outside it too.
    std::os::unix::fs::symlink(elsewhere.join("model.bin"), f.0.join("linked.bin")).unwrap();
    let t = transcriber(&f, Policy::Engine);
    for path in [elsewhere.join("model.bin"), f.0.join("linked.bin")] {
        let mut r = request(&f, tone());
        r.model = CheckedFile::unchecked(&path);
        let refused = t.transcribe(r);
        let Err(TranscribeError::Load { message, .. }) = &refused else {
            panic!("{refused:?}");
        };
        assert!(message.contains("not in the models folder"), "{message}");
    }
    assert_eq!(t.starts(), 0);
}

// Review of #228: a cache whose marker names no catalogue model is cleared before any worker uses it, whatever the
// start is for; a GPU worker killed at a deadline clears it too.

#[test]
fn a_first_start_for_the_voice_activity_model_clears_what_a_persons_model_left() {
    let f = folder("gpu-vad-first", "{}");
    with_gpu(&f, GPU, "{}");
    std::fs::write(f.0.join("theirs.bin"), b"lmgg model").unwrap();
    std::fs::write(f.0.join("ggml-silero.bin"), b"lmgg model").unwrap();
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    t.preload(&CheckedFile::unchecked(f.0.join("theirs.bin")).from_person());
    assert!(hang::wait(|| t.loads() == 1));
    // What that model's worker left, then the service stops.
    std::fs::write(cache.folder().join("program"), "for theirs.bin").unwrap();
    drop(t);
    // The next service's first request loads the voice activity model first, with a catalogue model.
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    let mut r = request(&f, tone());
    r.vad = Vad::File(CheckedFile::unchecked(f.0.join("ggml-silero.bin")));
    assert_eq!(text(t.transcribe(r)), "on the gpu");
    assert!(
        !cache.folder().join("program").exists(),
        "cleared before it"
    );
    assert_eq!(cache.model().as_deref(), Some("model.bin"));
}

#[test]
fn a_stop_between_clearing_the_marker_and_the_folder_leaves_nothing_trusted() {
    let f = folder("gpu-half-cleared", "{}");
    with_gpu(&f, GPU, "{}");
    std::fs::write(f.0.join("ggml-silero.bin"), b"lmgg model").unwrap();
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    t.preload(&CheckedFile::unchecked(f.0.join("model.bin")));
    assert!(hang::wait(|| t.loads() == 1));
    drop(t);
    // As `clear` leaves it when the service stops after removing the marker: the folder and its programs.
    std::fs::write(cache.folder().join("program"), "left").unwrap();
    std::fs::remove_file(
        f.0.join("cache/earful/shader-cache")
            .join(format!("{}.model", env!("CARGO_PKG_VERSION"))),
    )
    .unwrap();
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    let mut r = request(&f, tone());
    r.vad = Vad::File(CheckedFile::unchecked(f.0.join("ggml-silero.bin")));
    assert_eq!(text(t.transcribe(r)), "on the gpu");
    assert!(!cache.folder().join("program").exists());
}

#[test]
fn a_gpu_worker_killed_at_a_deadline_clears_the_cache_for_the_next() {
    let f = folder("gpu-deadline", "{}");
    with_gpu(
        &f,
        GPU,
        r#"{"faults": [{"at": "run", "fault": "hang", "unless": "fixed"}]}"#,
    );
    std::fs::write(f.0.join("fixed"), "").unwrap();
    let clock = Arc::new(FakeClock::new());
    let (t, rx, cache) = gpu_transcriber_on(
        &f,
        &[],
        Policy::Engine,
        Arc::clone(&clock) as Arc<dyn Clock>,
    );
    assert_eq!(text(t.transcribe(request(&f, tone()))), "on the gpu");
    std::fs::write(cache.folder().join("program"), "compiled").unwrap();
    std::fs::remove_file(f.0.join("fixed")).unwrap();
    let job = in_thread(&t, request(&f, tone()));
    until(&rx, "test fault: hang at run");
    // `ready`'s, the load's and the first job's deadlines, then this job's.
    deadlines(&clock, 4);
    clock.advance(job_within(16_000 * 60, Path::new("model.bin")));
    assert!(joined(job).is_err());
    assert!(
        !cache.folder().join("program").exists(),
        "a hang is not trusted"
    );
    assert_eq!(cache.model(), None);
    // The first request after the kill: a new GPU worker, on a cleared cache.
    std::fs::write(f.0.join("fixed"), "").unwrap();
    assert_eq!(text(t.transcribe(request(&f, tone()))), "on the gpu");
    assert_eq!(t.starts(), 2);
    assert_eq!(cache.model().as_deref(), Some("model.bin"));
}

#[test]
fn the_gpu_is_logged_only_once_a_model_runs_on_it() {
    let f = folder("gpu-log", "{}");
    with_gpu(&f, GPU, "{}");
    let (t, rx, _) = gpu_transcriber(&f, &[]);
    // A catalogue model marked for the CPU: the GPU worker runs it on the CPU, and says nothing of the GPU.
    let mut r = request(&f, tone());
    r.model = CheckedFile::unchecked(f.0.join("model.bin")).with_cpu_only(true);
    assert_eq!(text(t.transcribe(r)), "on the gpu");
    assert_eq!(t.on(), Backend::Cpu);
    let before: Vec<String> = rx.try_iter().collect();
    assert!(
        before.iter().all(|l| !l.contains("runs on the GPU")),
        "{before:?}"
    );
    // The next model lands on the GPU, and that is logged.
    std::fs::write(f.0.join("other.bin"), b"lmgg model").unwrap();
    let mut r = request(&f, tone());
    r.model = CheckedFile::unchecked(f.0.join("other.bin"));
    assert_eq!(text(t.transcribe(r)), "on the gpu");
    assert_eq!(t.on(), Backend::Vulkan);
    let lines: Vec<String> = rx.try_iter().collect();
    let gpu: Vec<&String> = lines
        .iter()
        .filter(|l| l.contains("runs on the GPU"))
        .collect();
    assert_eq!(gpu.len(), 1, "{lines:?}");
}

#[test]
fn a_first_start_for_the_voice_activity_model_keeps_no_other_catalogue_models_programs() {
    let f = folder("gpu-vad-other", "{}");
    with_gpu(&f, GPU, "{}");
    std::fs::write(f.0.join("other.bin"), b"lmgg model").unwrap();
    std::fs::write(f.0.join("ggml-silero.bin"), b"lmgg model").unwrap();
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    t.preload(&CheckedFile::unchecked(f.0.join("model.bin")));
    assert!(hang::wait(|| t.loads() == 1));
    std::fs::write(cache.folder().join("program"), "for model.bin").unwrap();
    drop(t);
    // The start for the voice activity model keeps model.bin's folder, which is not fresh: other.bin then gets a
    // worker of its own, on a cleared one.
    let (t, _rx, cache) = gpu_transcriber(&f, &[]);
    let mut r = request(&f, tone());
    r.model = CheckedFile::unchecked(f.0.join("other.bin"));
    r.vad = Vad::File(CheckedFile::unchecked(f.0.join("ggml-silero.bin")));
    assert_eq!(text(t.transcribe(r)), "on the gpu");
    assert!(!cache.folder().join("program").exists());
    assert_eq!(cache.model().as_deref(), Some("other.bin"));
    assert_eq!(t.starts(), 2);
}

// The GPU fallback (design 9, 10; task 4.8): one GPU crash moves the service to the CPU for its life, retries that
// dictation there once, asks for `backend = "cpu"` to be saved unless `EARFUL_VARIANT` chose the build, and leaves a
// `gpu_fallback` note for the next outcome. A deadline is not a crash for this.

/// Counts the calls of a transcriber's fallback hook.
fn hooked(t: &WorkerTranscriber) -> Arc<std::sync::atomic::AtomicU32> {
    let saved = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let count = Arc::clone(&saved);
    t.on_gpu_fallback(Arc::new(move || {
        count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }));
    saved
}

fn calls(saved: &std::sync::atomic::AtomicU32) -> u32 {
    saved.load(std::sync::atomic::Ordering::SeqCst)
}

#[test]
fn a_gpu_crash_in_a_dictation_retries_it_on_the_cpu_for_good() {
    let f = folder("gpu-fallback", "{}");
    with_gpu(&f, GPU, r#"{"faults": [{"at": "run", "fault": "abort"}]}"#);
    let (t, rx, _) = gpu_transcriber(&f, &[]);
    let saved = hooked(&t);
    assert!(!t.take_gpu_fallback());
    assert!(
        text(t.transcribe(request(&f, tone()))).contains("hello"),
        "the CPU worker's text"
    );
    let line = line_with(&rx, "GPU speech engine crashed");
    assert!(line.starts_with("earful: warning: "), "{line}");
    assert_eq!(t.starts(), 2, "the GPU worker, then the CPU one");
    assert_eq!(calls(&saved), 1, "backend = cpu is saved");
    assert_eq!(t.on(), Backend::Cpu);
    // The note, once: for the outcome of this dictation.
    assert!(t.take_gpu_fallback());
    assert!(!t.take_gpu_fallback());
    // For the rest of the service's life: a new worker is a CPU one, and nothing more is saved.
    signal(t.last_pid().unwrap(), rustix::process::Signal::KILL);
    until_ended(t.last_pid().unwrap());
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert_eq!(t.starts(), 3);
    assert_eq!(calls(&saved), 1);
    assert!(!t.take_gpu_fallback());
}

#[test]
fn a_build_earful_variant_chose_runs_on_the_cpu_without_saving_but_still_notes_it() {
    let f = folder("gpu-forced", "{}");
    with_gpu(&f, GPU, r#"{"faults": [{"at": "run", "fault": "abort"}]}"#);
    let (mut setup, _rx) = setup(&f, Policy::Engine, Arc::new(RealClock::new()));
    let mut args: Vec<std::ffi::OsString> = vec!["--test-script".into()];
    args.push(f.0.join("gpu.json").into());
    if let Ok(builds) = &mut setup.builds {
        builds.gpu = Some(Build::new(binary(), args));
        builds.forced = true;
    }
    let t = WorkerTranscriber::new(setup).unwrap();
    let saved = hooked(&t);
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert_eq!(calls(&saved), 0, "the config does not decide the build");
    assert!(t.take_gpu_fallback());
}

#[test]
fn a_gpu_crash_at_a_load_moves_to_the_cpu_and_the_next_dictation_carries_the_note() {
    let f = folder("gpu-load-crash", "{}");
    with_gpu(&f, GPU, r#"{"faults": [{"at": "load", "fault": "abort"}]}"#);
    let (t, _rx, _) = gpu_transcriber(&f, &[]);
    let saved = hooked(&t);
    t.preload(&CheckedFile::unchecked(f.0.join("model.bin")));
    assert!(hang::wait(|| calls(&saved) == 1));
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert!(t.take_gpu_fallback());
    assert_eq!(t.starts(), 2);
}

#[test]
fn a_cpu_crash_is_no_gpu_fallback() {
    let f = folder(
        "cpu-crash",
        r#"{"faults": [{"at": "run", "fault": "abort", "unless": "fixed"}]}"#,
    );
    let t = transcriber(&f, Policy::Engine);
    let saved = hooked(&t);
    assert!(
        t.transcribe(request(&f, tone())).is_err(),
        "no retry on the same build"
    );
    assert_eq!(t.starts(), 1);
    assert_eq!(calls(&saved), 0);
    assert!(!t.take_gpu_fallback());
}

#[test]
fn the_retry_on_the_cpu_runs_once_and_its_crash_counts() {
    let f = folder(
        "gpu-and-cpu-crash",
        r#"{"faults": [{"at": "run", "fault": "abort"}]}"#,
    );
    with_gpu(&f, GPU, r#"{"faults": [{"at": "run", "fault": "abort"}]}"#);
    let (t, _rx, _) = gpu_transcriber(&f, &[]);
    let saved = hooked(&t);
    let error = t.transcribe(request(&f, tone())).unwrap_err();
    assert!(error.to_string().contains("stopped"), "{error}");
    assert_eq!(t.starts(), 2, "one retry");
    assert_eq!(calls(&saved), 1);
    assert!(
        t.take_gpu_fallback(),
        "the note goes with the failed outcome too"
    );
}

#[test]
fn a_gpu_worker_past_its_deadline_is_no_gpu_fallback() {
    let f = folder("gpu-slow", "{}");
    with_gpu(
        &f,
        GPU,
        r#"{"faults": [{"at": "run", "fault": "hang", "unless": "fixed"}]}"#,
    );
    let clock = Arc::new(FakeClock::new());
    let (t, rx, _) = gpu_transcriber_on(
        &f,
        &[],
        Policy::Engine,
        Arc::clone(&clock) as Arc<dyn Clock>,
    );
    let saved = hooked(&t);
    let job = in_thread(&t, request(&f, tone()));
    until(&rx, "test fault: hang at run");
    // `ready`'s, the load's and the job's deadlines.
    deadlines(&clock, 3);
    clock.advance(job_within(16_000 * 60, Path::new("model.bin")));
    let error = joined(job).unwrap_err();
    assert!(error.to_string().contains("took too long"), "{error}");
    assert_eq!(t.starts(), 1, "no retry on the CPU");
    assert_eq!(calls(&saved), 0);
    assert!(!t.take_gpu_fallback());
    // The GPU is still the worker.
    std::fs::write(f.0.join("fixed"), "").unwrap();
    assert_eq!(text(t.transcribe(request(&f, tone()))), "on the gpu");
}

#[test]
fn a_gpu_worker_that_died_while_idle_moves_to_the_cpu() {
    let f = folder("gpu-idle-death", "{}");
    with_gpu(&f, GPU, "{}");
    let (t, rx, _) = gpu_transcriber(&f, &[]);
    let saved = hooked(&t);
    assert_eq!(text(t.transcribe(request(&f, tone()))), "on the gpu");
    let pid = t.last_pid().unwrap();
    signal(pid, rustix::process::Signal::KILL);
    until_ended(pid);
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    until(&rx, "stopped while idle (signal: 9");
    assert_eq!(t.starts(), 2, "the GPU worker, then the CPU one");
    assert_eq!(calls(&saved), 1, "backend = cpu is saved");
    assert_eq!(t.on(), Backend::Cpu);
    assert!(t.take_gpu_fallback());
}

#[test]
fn a_dictation_the_cpu_fails_after_an_idle_gpu_death_is_not_run_again() {
    let f = folder(
        "gpu-idle-death-cpu-fails",
        r#"{"faults": [{"at": "run", "fault": "abort"}]}"#,
    );
    with_gpu(&f, GPU, "{}");
    let (t, rx, _) = gpu_transcriber(&f, &[]);
    let saved = hooked(&t);
    assert_eq!(text(t.transcribe(request(&f, tone()))), "on the gpu");
    let pid = t.last_pid().unwrap();
    signal(pid, rustix::process::Signal::KILL);
    until_ended(pid);
    // The GPU crash was not this dictation's: its own failure, on the CPU, ends it.
    let error = t.transcribe(request(&f, tone())).unwrap_err();
    assert!(error.to_string().contains("stopped"), "{error}");
    assert_eq!(t.starts(), 2, "no second CPU worker");
    assert_eq!(calls(&saved), 1);
    assert!(
        !rx.try_iter().any(|line| line.contains("transcribed again")),
        "no retry"
    );
}

#[test]
fn a_dictation_cancelled_before_its_gpu_worker_crashed_is_not_run_again() {
    let f = folder("gpu-crash-cancelled", "{}");
    with_gpu(&f, GPU, r#"{"faults": [{"at": "run", "fault": "hang"}]}"#);
    let (t, rx, _) = gpu_transcriber(&f, &[]);
    let saved = hooked(&t);
    let first = request(&f, tone());
    let cancel = first.cancel.clone();
    let job = in_thread(&t, first);
    until(&rx, "test fault: hang at run");
    let pid = t.last_pid().unwrap();
    // Cancelled, then the GPU worker crashes before the grace ends.
    cancel.cancel();
    signal(pid, rustix::process::Signal::KILL);
    // The cancelled dictation may end before the transcriber sees the crash: a crash all the same, so Earful
    // moves to the CPU.
    assert!(joined(job).is_err());
    assert!(hang::wait(|| calls(&saved) == 1));
    // Jobs run in order: once the next dictation is done on the CPU, the cancelled one was never run again.
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert_eq!(
        t.starts(),
        2,
        "the GPU worker, then one CPU worker for the next dictation"
    );
    assert!(
        !rx.try_iter().any(|line| line.contains("transcribed again")),
        "no retry"
    );
}

#[test]
fn a_dictation_the_cpu_fails_after_a_gpu_crash_at_a_preload_is_not_run_again() {
    let f = folder(
        "gpu-preload-crash-cpu-fails",
        r#"{"faults": [{"at": "run", "fault": "abort"}]}"#,
    );
    with_gpu(&f, GPU, r#"{"faults": [{"at": "load", "fault": "abort"}]}"#);
    let (t, rx, _) = gpu_transcriber(&f, &[]);
    let saved = hooked(&t);
    t.preload(&CheckedFile::unchecked(f.0.join("model.bin")));
    assert!(hang::wait(|| calls(&saved) == 1));
    // The GPU crash was the preload's: the dictation's own failure, on the CPU, ends it.
    let error = t.transcribe(request(&f, tone())).unwrap_err();
    assert!(error.to_string().contains("stopped"), "{error}");
    assert_eq!(t.starts(), 2, "no second CPU worker");
    assert!(
        !rx.try_iter().any(|line| line.contains("transcribed again")),
        "no retry"
    );
}

#[test]
fn a_gpu_reply_over_the_text_budget_is_no_gpu_fallback() {
    let f = folder("gpu-too-much-text", "{}");
    let long = "x".repeat(400);
    std::fs::write(
        f.0.join("gpu.json"),
        format!(
            r#"{{"version": 1, "transcripts": [{{"result": "text", "text": "{long}"}}], "worker": {{"devices": {GPU}}}}}"#
        ),
    )
    .unwrap();
    let (t, _rx, _) = gpu_transcriber(&f, &[]);
    let saved = hooked(&t);
    let error = t.transcribe(request(&f, tone())).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("more text than the audio can hold"),
        "{error}"
    );
    assert_eq!(t.starts(), 1, "no retry on the CPU");
    assert_eq!(calls(&saved), 0);
    assert!(!t.take_gpu_fallback());
    // The GPU is still the worker.
    let error = t.transcribe(request(&f, tone())).unwrap_err();
    assert!(error.to_string().contains("more text"), "{error}");
    assert_eq!(t.starts(), 2);
    assert_eq!(t.on(), Backend::Vulkan);
}

// Pinned builds (design 5): the service runs the installed build it opened and hashed, as that open file.

#[test]
fn a_pinned_build_runs_as_the_file_it_hashed_even_after_its_path_is_replaced() {
    let f = folder("pinned", "{}");
    // A release layout: the test worker in `libexec/` with its hash in the list.
    let libexec = f.0.join("libexec");
    std::fs::create_dir_all(&libexec).unwrap();
    let worker = libexec.join("earful-transcribe");
    std::fs::copy(binary(), &worker).unwrap();
    let sum = std::process::Command::new("sha256sum")
        .arg(&worker)
        .output()
        .unwrap();
    let sha = String::from_utf8(sum.stdout)
        .unwrap()
        .split(' ')
        .next()
        .unwrap()
        .to_owned();
    std::fs::write(
        libexec.join(earful::worker::pin::LIST),
        format!("{sha}  earful-transcribe\n"),
    )
    .unwrap();
    let pinned =
        earful::worker::pin::pin(&earful::worker::installed(&f.0.join("earful")).unwrap()).unwrap();
    assert!(pinned.pinned());
    let (mut setup, _rx) = setup(&f, Policy::Engine, Arc::new(RealClock::new()));
    let build = Build::opened(
        pinned.baseline(),
        vec!["--test-script".into(), f.0.join("script.json").into()],
    );
    assert_eq!(build.installed(), Some(worker.as_path()));
    setup.builds = Ok(Builds::cpu_only(build));
    let t = WorkerTranscriber::new(setup).unwrap();
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    // Another program renamed over the path, then the worker gone: the next start still runs the hashed one.
    let other = f.0.join("other");
    std::fs::write(&other, "#!/bin/sh\nexit 3\n").unwrap();
    std::fs::set_permissions(&other, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    std::fs::rename(&other, &worker).unwrap();
    let pid = t.last_pid().unwrap();
    signal(pid, rustix::process::Signal::KILL);
    until_ended(pid);
    assert!(text(t.transcribe(request(&f, tone()))).contains("hello"));
    assert_eq!(t.starts(), 2);
}

#[test]
fn the_worker_gets_none_of_the_services_environment() {
    // isolate-speech-engine design 3: the worker's environment is what its build is given and nothing else, so no
    // `TRANSCRIBE_*` variable (`TRANSCRIBE_DUMP_DIR` writes data derived from the person's audio to disk), `LD_*` or
    // `HOME` of the service reaches the engine. The service no longer takes them out of its own environment first.
    let f = folder("environment", "{}");
    let seen = f.0.join("environment");
    let worker = script_file(
        &f,
        "records-its-environment",
        &format!("export -p > '{}'; exit 1", seen.display()),
        "755",
    );
    let (sink, _, _) = lines();
    let started = Worker::start(
        &Supervisor::new().unwrap(),
        Spawn {
            binary: worker,
            env: vec![("ONLY".into(), "this".into())],
            ..spawn(&f, env!("CARGO_PKG_VERSION"), sink)
        },
    );
    assert!(started.is_err(), "the script never says ready");
    let names: Vec<String> = std::fs::read_to_string(&seen)
        .unwrap()
        .lines()
        .filter_map(|line| {
            let line = line
                .strip_prefix("declare -x ")
                .or_else(|| line.strip_prefix("export "))?;
            Some(line.split('=').next()?.to_owned())
        })
        // What the shell sets for itself.
        .filter(|name| !["PWD", "OLDPWD", "SHLVL", "_"].contains(&name.as_str()))
        .collect();
    assert_eq!(names, ["ONLY"], "{names:?}");
    // This process has a PATH; none of it reached the worker.
    assert!(std::env::var_os("PATH").is_some());
}
