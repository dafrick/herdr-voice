//! The service's worker client against the real test-mode worker binary (isolate-speech-engine task 4.1, design 5,
//! 12): its start and version check, loads with the open file, jobs and cancel, and each fault cue of the test
//! script's `worker` (task 3.3). Every wait is on an event: a reply, a stderr line, the end of the channel, an exit.
//!
//! The worker is the test-mode build in `target/test-worker/` that `just earful-test` makes first (task 5.3).
#![cfg(feature = "test-mode")]

use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};

#[path = "common/scratch.rs"]
mod scratch;
use scratch::Scratch;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use earful::transcribe::{CancelToken, CheckedFile};
use earful::worker::{GRACE, SegmentResult, Spawn, Supervisor, Worker, WorkerError, stderr};
use earful_engine_ipc::message::{Begin, Mode, Role};
use earful_engine_ipc::{FrameError, Violation};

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
        version: version.into(),
        stats: true,
        grace: GRACE,
        stderr,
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

/// Waits for a stderr line that holds `text`.
fn until(rx: &mpsc::Receiver<String>, text: &str) {
    loop {
        let line = rx.recv().expect("stderr ended");
        if line.contains(text) {
            return;
        }
    }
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
        let loaded = w.load(Role::Whisper, &model, None, 1).unwrap();
        assert_eq!(loaded.file, earful::worker::key(model.id()));
    }
    for _ in 0..2 {
        let results = w.run(begin(), &[0; 1600], &CancelToken::new()).unwrap();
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
        w.run(begin(), &[0; 160], &cancel),
        Err(WorkerError::Cancelled)
    ));
    // The worker is still usable.
    std::fs::write(f.0.join("open"), "").unwrap();
    assert!(w.run(begin(), &[0; 160], &CancelToken::new()).is_ok());
}

#[test]
fn a_crash_or_an_early_exit_ends_the_worker() {
    for (name, cue) in [
        ("abort", r#"{"faults": [{"at": "run", "fault": "abort"}]}"#),
        ("exit", r#"{"faults": [{"at": "run", "fault": "exit"}]}"#),
    ] {
        let f = folder(name, cue);
        let mut w = start(&f);
        let error = w.run(begin(), &[0; 160], &CancelToken::new()).unwrap_err();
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
    let error = w.load(Role::Whisper, &model(&f), None, 1).unwrap_err();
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
    opener.join().unwrap();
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
        w.load(Role::Whisper, &model, None, 1),
        Err(WorkerError::Changed)
    ));
    // It parsed bytes nobody checked, so it is gone: the next request finds no worker.
    let error = w.run(begin(), &[0; 160], &CancelToken::new()).unwrap_err();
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
    let error = w.run(begin(), &samples, &CancelToken::new()).unwrap_err();
    assert!(matches!(error, WorkerError::Misuse(_)), "{error:?}");
    // Nothing of it reached the worker, which still runs a job.
    let results = w.run(begin(), &[0; 160], &CancelToken::new()).unwrap();
    assert_eq!(results.len(), 1);
    let (status, killed) = w.shutdown();
    assert!(status.unwrap().success());
    assert!(!killed);
}
