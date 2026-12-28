//! The test-mode worker through its real binary (task 3.1a, design 12): the service's end of a socket pair as its
//! stdin, the test script's results behind the real channel.
#![cfg(feature = "test-mode")]

use std::fs::File;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use earful_engine_ipc::fd::send_load;
use earful_engine_ipc::frame::{Kind, write_frame};
use earful_engine_ipc::message::*;
use earful_engine_ipc::{Audio, Checker, FromWorker, ToWorker};

const WORKER: &str = env!("CARGO_BIN_EXE_earful-transcribe");

/// A worker process, killed if a test fails before it exits.
struct Worker {
    child: Child,
    socket: UnixStream,
    checker: Checker,
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Worker {
    fn start(script: &Path) -> Worker {
        let (socket, theirs) = UnixStream::pair().unwrap();
        let child = Command::new(WORKER)
            .arg("--service-pid")
            .arg(std::process::id().to_string())
            .arg("--models")
            .arg(script.parent().unwrap())
            .arg("--test-script")
            .arg(script)
            .env_clear()
            .stdin(Stdio::from(OwnedFd::from(theirs)))
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut w = Worker {
            child,
            socket,
            checker: Checker::new(env!("CARGO_PKG_VERSION"), false),
        };
        assert!(matches!(w.reply(), FromWorker::Ready(_)));
        w
    }

    fn reply(&mut self) -> FromWorker {
        self.checker.read(&mut self.socket).unwrap()
    }

    fn control(&mut self, message: ToWorker) {
        write_frame(&mut self.socket, Kind::Control, &message.to_body()).unwrap();
    }

    /// One whole job of `samples` silent samples.
    fn job(&mut self, job: u64, samples: usize) {
        let begin = Begin {
            job,
            mode: Mode::Whole,
            language: None,
            prompt: None,
            vad: true,
        };
        self.checker.sent_begin(&begin).unwrap();
        self.control(ToWorker::Begin(begin));
        self.checker.sent_audio(job, 0, samples).unwrap();
        let audio = Audio {
            job,
            seq: 0,
            samples: vec![0; samples],
        };
        write_frame(&mut self.socket, Kind::Audio, &audio.encode().unwrap()).unwrap();
        self.checker.sent_finish(job).unwrap();
        self.control(ToWorker::Finish { job });
    }
}

/// A test script in a folder of its own, removed when the test ends, passed or not.
struct ScriptFile {
    dir: PathBuf,
    file: PathBuf,
}

impl Drop for ScriptFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn script(name: &str, json: &str) -> ScriptFile {
    let dir = std::env::temp_dir().join(format!("earful-transcribe-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("script.json");
    std::fs::write(&file, json).unwrap();
    ScriptFile { dir, file }
}

#[test]
fn the_scripted_worker_transcribes_through_the_channel() {
    let file = script(
        "scripted",
        r#"{"version": 1, "transcripts": [
            {"result": "text", "text": "hello world"},
            {"result": "no_speech"},
            {"result": "error", "detail": "model crashed"}
        ]}"#,
    );
    let mut w = Worker::start(&file.file);
    let model = File::open(WORKER).unwrap();
    let key = FileKey {
        dev: model.metadata().unwrap().dev(),
        ino: model.metadata().unwrap().ino(),
        size: 1,
        ctime: 0,
        ctime_nsec: 0,
        mtime: 0,
        mtime_nsec: 0,
    };
    w.checker.sent_load(Role::Whisper, key, None).unwrap();
    let load = ToWorker::Load(Load {
        role: Role::Whisper,
        file: key,
        device: None,
        threads: 1,
    });
    send_load(&w.socket, &load, model.as_fd()).unwrap();
    assert!(matches!(w.reply(), FromWorker::Loaded(l) if l.file == key));

    w.job(1, 16_000);
    let FromWorker::Segment(segment) = w.reply() else {
        panic!("not a segment")
    };
    assert_eq!(segment.pieces[0].text, "hello world");
    assert_eq!(
        segment.span,
        Span {
            start: 0,
            end: 16_000
        }
    );
    assert_eq!(w.reply(), FromWorker::Done { job: 1 });

    w.job(2, 16_000);
    assert_eq!(w.reply(), FromWorker::NoSpeech { job: 2, seq: 0 });
    assert_eq!(w.reply(), FromWorker::Done { job: 2 });

    // The last result repeats.
    for job in [3, 4] {
        w.job(job, 160);
        assert_eq!(
            w.reply(),
            FromWorker::Failed {
                job,
                message: "model crashed".into()
            }
        );
    }

    w.control(ToWorker::Shutdown {});
    assert!(w.child.wait().unwrap().success());
}

#[test]
fn a_cancel_ends_a_held_transcription() {
    // The gate never opens: only the cancel can end the job.
    let file = script(
        "held",
        r#"{"version": 1, "transcripts": [{"result": "text", "text": "held", "until": "/nonexistent/earful-gate"}]}"#,
    );
    let mut w = Worker::start(&file.file);
    w.job(1, 160);
    w.checker.sent_cancel(1).unwrap();
    w.control(ToWorker::Cancel { job: 1 });
    assert_eq!(w.reply(), FromWorker::Cancelled { job: 1 });
    w.control(ToWorker::Shutdown {});
    assert!(w.child.wait().unwrap().success());
}

#[test]
fn the_worker_refuses_a_script_it_cannot_read_and_unknown_arguments() {
    let pid = std::process::id().to_string();
    let status = |args: &[&str]| {
        Command::new(WORKER)
            .arg("--service-pid")
            .arg(&pid)
            .args(args)
            .env_clear()
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .code()
    };
    let models = std::env::temp_dir();
    let models = models.to_str().unwrap();
    assert_eq!(
        status(&[
            "--models",
            models,
            "--test-script",
            "/nonexistent/script.json"
        ]),
        Some(1)
    );
    assert_eq!(status(&["--models", models, "--colour"]), Some(2));
    // A missing script in a folder that exists reaches the script loader.
    let missing = std::env::temp_dir().join(format!("earful-missing-{}.json", std::process::id()));
    let out = Command::new(WORKER)
        .arg("--service-pid")
        .arg(&pid)
        .args(["--models", models, "--test-script"])
        .arg(&missing)
        .env_clear()
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains(&format!("{}: No such file", missing.display())),
        "{stderr}"
    );
    // Its folder is one the worker may read under Landlock, so it must be a folder of its own: never relative, never
    // the root.
    // Nor one whose folder resolves to the root: through `..`, or through a link.
    let link = script("link-to-root", "{}");
    std::os::unix::fs::symlink("/", link.dir.join("root")).unwrap();
    let through_link = link.dir.join("root/script.json");
    let through_dots = "/tmp/../script.json";
    for script in [
        "script.json",
        "tests/script.json",
        "/script.json",
        through_dots,
        through_link.to_str().unwrap(),
    ] {
        assert_eq!(
            status(&["--models", models, "--test-script", script]),
            Some(2),
            "{script}"
        );
    }
    assert_eq!(
        status(&["--models", models]),
        Some(2),
        "a test-mode worker needs its script"
    );
}
