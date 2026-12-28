//! The test-mode worker's faults on cue (task 3.3, isolate-speech-engine design 12), through its real binary, so the
//! service's tests can count on them: a crash, a hang, an early exit, a malformed or oversized reply, a stderr flood
//! or escape sequences, and a slow start. Each test waits for events (the fault's stderr line, a reply, the end of
//! the channel, the exit status), never for time.
#![cfg(feature = "test-mode")]

use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::{ChildStderr, Command, Stdio};

use earful_engine_ipc::fd::send_load;
use earful_engine_ipc::frame::{FrameError, Kind, write_frame};
use earful_engine_ipc::message::{Begin, FileKey, Load, Mode, Role};
use earful_engine_ipc::{Audio, Checker, FromWorker, ToWorker, Violation};

const WORKER: &str = env!("CARGO_BIN_EXE_earful-transcribe");

/// A child killed and reaped if a test fails before it exits.
struct Reaped(std::process::Child);

impl Drop for Reaped {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// A script and its gates in a folder of its own, removed when the test ends, passed or not.
struct Folder(PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn folder(name: &str, worker: &str) -> Folder {
    let dir = std::env::temp_dir().join(format!("earful-faults-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("script.json"),
        format!(
            r#"{{"version": 1, "transcripts": [{{"result": "text", "text": "hello"}}], "worker": {worker}}}"#
        ),
    )
    .unwrap();
    Folder(dir)
}

struct Worker {
    child: Reaped,
    socket: UnixStream,
    stderr: Option<BufReader<ChildStderr>>,
    checker: Checker,
}

impl Worker {
    fn start(folder: &Folder) -> Worker {
        Worker::start_with(folder, &[])
    }

    /// [`Worker::start`] with `more` arguments after the script.
    fn start_with(folder: &Folder, more: &[&str]) -> Worker {
        let (socket, theirs) = UnixStream::pair().unwrap();
        let mut child = Command::new(WORKER)
            .arg("--service-pid")
            .arg(std::process::id().to_string())
            .arg("--models")
            .arg(&folder.0)
            .arg("--test-script")
            .arg(folder.0.join("script.json"))
            .args(more)
            .env_clear()
            .stdin(Stdio::from(OwnedFd::from(theirs)))
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = Some(BufReader::new(child.stderr.take().unwrap()));
        Worker {
            child: Reaped(child),
            socket,
            stderr,
            checker: Checker::new(env!("CARGO_PKG_VERSION"), false),
        }
    }

    fn reply(&mut self) -> Result<FromWorker, Violation> {
        self.checker.read(&mut self.socket)
    }

    fn ready(&mut self) {
        assert!(matches!(self.reply(), Ok(FromWorker::Ready(_))));
    }

    /// Reads stderr up to the line that holds `text`.
    fn stderr_until(&mut self, text: &str) {
        let mut line = String::new();
        loop {
            line.clear();
            assert!(
                self.stderr.as_mut().unwrap().read_line(&mut line).unwrap() > 0,
                "stderr ended before {text:?}"
            );
            if line.contains(text) {
                return;
            }
        }
    }

    fn load(&mut self) {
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
        self.checker.sent_load(Role::Whisper, key, None).unwrap();
        let load = ToWorker::Load(Load {
            role: Role::Whisper,
            file: key,
            device: None,
            threads: 1,
        });
        send_load(&self.socket, &load, model.as_fd()).unwrap();
    }

    fn job(&mut self) {
        let begin = Begin {
            job: 1,
            mode: Mode::Whole,
            language: None,
            prompt: None,
            vad: true,
        };
        self.checker.sent_begin(&begin).unwrap();
        self.control(ToWorker::Begin(begin));
        self.checker.sent_audio(1, 0, 160).unwrap();
        let audio = Audio {
            job: 1,
            seq: 0,
            samples: vec![0; 160],
        };
        write_frame(&mut self.socket, Kind::Audio, &audio.encode().unwrap()).unwrap();
        self.checker.sent_finish(1).unwrap();
        self.control(ToWorker::Finish { job: 1 });
    }

    fn control(&mut self, message: ToWorker) {
        write_frame(&mut self.socket, Kind::Control, &message.to_body()).unwrap();
    }

    fn exit(mut self) -> std::process::ExitStatus {
        self.child.0.wait().unwrap()
    }
}

fn closed(reply: Result<FromWorker, Violation>) -> bool {
    matches!(reply, Err(Violation::Frame(FrameError::Closed)))
}

#[test]
fn an_abort_at_each_step_is_a_crash() {
    for (step, before) in [("start", 0), ("load", 1), ("run", 2)] {
        let f = folder(
            &format!("abort-{step}"),
            &format!(r#"{{"faults": [{{"at": "{step}", "fault": "abort"}}]}}"#),
        );
        let mut w = Worker::start(&f);
        if before >= 1 {
            w.ready();
            w.load();
        }
        if before >= 2 {
            assert!(matches!(w.reply(), Ok(FromWorker::Loaded(_))));
            w.job();
        }
        w.stderr_until(&format!("test fault: abort at {step}"));
        assert!(closed(w.reply()), "{step}");
        assert_eq!(w.exit().signal(), Some(libc::SIGABRT), "{step}");
    }
}

#[test]
fn an_early_exit_closes_the_channel_with_status_0() {
    let f = folder("exit", r#"{"faults": [{"at": "load", "fault": "exit"}]}"#);
    let mut w = Worker::start(&f);
    w.ready();
    w.load();
    assert!(closed(w.reply()));
    assert!(w.exit().success());
}

#[test]
fn a_hang_answers_nothing_until_it_is_killed() {
    let f = folder("hang", r#"{"faults": [{"at": "run", "fault": "hang"}]}"#);
    let mut w = Worker::start(&f);
    w.ready();
    w.load();
    assert!(matches!(w.reply(), Ok(FromWorker::Loaded(_))));
    w.job();
    w.stderr_until("test fault: hang at run");
    // It hangs: neither a cancel nor `shutdown` gets it out. Only the kill the service would send ends it, and
    // then the channel holds nothing: no `cancelled`, no result, and it did not exit on its own.
    w.checker.sent_cancel(1).unwrap();
    w.control(ToWorker::Cancel { job: 1 });
    w.control(ToWorker::Shutdown {});
    killed_with_nothing_said(w);
}

/// Kills a worker that should be hanging, and checks that it was: killed by this signal, not exited, and nothing
/// on its channel.
fn killed_with_nothing_said(mut w: Worker) {
    w.child.0.kill().unwrap();
    let status = w.child.0.wait().unwrap();
    assert_eq!(status.signal(), Some(libc::SIGKILL), "{status:?}");
    let reply = w.reply();
    // The end of the channel, or a reset when frames sent to it were still unread: no frame either way.
    let ended = match &reply {
        Err(Violation::Frame(FrameError::Closed)) => true,
        Err(Violation::Frame(FrameError::Io(e))) => e.kind() == std::io::ErrorKind::ConnectionReset,
        _ => false,
    };
    assert!(ended, "a frame from a worker that hangs: {reply:?}");
}

#[test]
fn a_worker_can_ignore_shutdown_while_idle() {
    let f = folder(
        "idle-shutdown",
        r#"{"faults": [{"at": "shutdown", "fault": "hang"}]}"#,
    );
    let mut w = Worker::start(&f);
    w.ready();
    w.control(ToWorker::Shutdown {});
    w.stderr_until("test fault: hang at shutdown");
    killed_with_nothing_said(w);
}

#[test]
fn a_malformed_or_oversized_reply_breaks_the_protocol() {
    let f = folder(
        "malformed",
        r#"{"faults": [{"at": "run", "fault": "malformed_reply"}]}"#,
    );
    let mut w = Worker::start(&f);
    w.ready();
    w.load();
    assert!(matches!(w.reply(), Ok(FromWorker::Loaded(_))));
    w.job();
    assert!(matches!(w.reply(), Err(Violation::Message(_))));

    let f = folder(
        "oversized",
        r#"{"faults": [{"at": "start", "fault": "oversized_reply"}]}"#,
    );
    let mut w = Worker::start(&f);
    assert!(matches!(
        w.reply(),
        Err(Violation::Frame(FrameError::TooLong {
            kind: Kind::Reply,
            ..
        }))
    ));
}

#[test]
fn a_stderr_flood_and_escape_sequences_then_it_goes_on() {
    let f = folder(
        "stderr",
        r#"{"faults": [{"at": "start", "fault": "stderr_flood"}, {"at": "start", "fault": "stderr_escapes"}]}"#,
    );
    let mut w = Worker::start(&f);
    // The flood is more than a pipe holds, so stderr is read on a thread while the channel waits for `ready`.
    let mut stderr = w.stderr.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut all = Vec::new();
        stderr.read_to_end(&mut all).unwrap();
        all
    });
    w.ready();
    w.control(ToWorker::Shutdown {});
    assert!(w.exit().success());
    let all = reader.join().unwrap();
    assert!(all.len() > 4 << 20, "{} bytes", all.len());
    for byte in [0x1b, 0x9b, 0x00] {
        assert!(all.contains(&byte), "byte {byte:#04x}");
    }
    assert!(
        String::from_utf8(all).is_err(),
        "bytes that are not UTF-8, as a C library can write"
    );
}

#[test]
fn a_slow_start_waits_for_its_gate() {
    let f = folder("slow", r#"{"start_until": "go"}"#);
    let mut w = Worker::start(&f);
    w.stderr_until("waiting for");
    // Nothing on the channel yet: `ready` comes only after the gate.
    w.socket.set_nonblocking(true).unwrap();
    let mut byte = [0u8; 1];
    assert_eq!(
        w.socket.read(&mut byte).unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    w.socket.set_nonblocking(false).unwrap();
    std::fs::write(f.0.join("go"), "").unwrap();
    w.ready();
}

#[test]
fn a_fault_is_skipped_once_its_file_exists() {
    let f = folder(
        "unless",
        r#"{"faults": [{"at": "start", "fault": "abort", "unless": "recovered"}]}"#,
    );
    let mut w = Worker::start(&f);
    assert!(closed(w.reply()));
    assert_eq!(w.exit().signal(), Some(libc::SIGABRT));
    // The next worker gets through.
    std::fs::write(f.0.join("recovered"), "").unwrap();
    let mut w = Worker::start(&f);
    w.ready();
    w.control(ToWorker::Shutdown {});
    assert!(w.exit().success());
}

#[test]
fn a_script_can_list_gpus_and_a_load_onto_one_says_vulkan() {
    let f = folder(
        "devices",
        r#"{"devices": [{"kind": "vulkan", "name": "Vulkan0", "description": "Scripted GPU"}]}"#,
    );
    let mut w = Worker::start(&f);
    let Ok(FromWorker::Ready(ready)) = w.reply() else {
        panic!("no ready");
    };
    assert_eq!(ready.devices.len(), 1);
    assert_eq!(ready.devices[0].description, "Scripted GPU");
    // The checker now knows device 0, so a load may name it.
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
    w.checker.sent_load(Role::Whisper, key, Some(0)).unwrap();
    let load = ToWorker::Load(Load {
        role: Role::Whisper,
        file: key,
        device: Some(0),
        threads: 1,
    });
    send_load(&w.socket, &load, model.as_fd()).unwrap();
    let Ok(FromWorker::Loaded(loaded)) = w.reply() else {
        panic!("not loaded");
    };
    assert_eq!(loaded.backend, earful_engine_ipc::message::Backend::Vulkan);
    w.control(ToWorker::Shutdown {});
    assert!(w.exit().success());
}

/// `--test-gpu` plays the script's `gpu_worker` instead of its `worker`, so one script gives a test-mode service both
/// its GPU and its CPU worker (task 4.8's journey).
#[test]
fn with_test_gpu_the_worker_plays_the_scripts_gpu_worker() {
    let f = folder("test-gpu", "{}");
    let script = std::fs::read_to_string(f.0.join("script.json")).unwrap();
    let gpu = r#", "gpu_worker": {"devices": [{"kind": "vulkan", "name": "Vulkan0", "description": "Scripted GPU"}]}}"#;
    std::fs::write(
        f.0.join("script.json"),
        format!("{}{gpu}", script.trim_end().strip_suffix('}').unwrap()),
    )
    .unwrap();
    let mut w = Worker::start_with(&f, &["--test-gpu"]);
    let Ok(FromWorker::Ready(ready)) = w.reply() else {
        panic!("no ready");
    };
    assert_eq!(ready.devices.len(), 1, "the GPU worker's devices");
    w.control(ToWorker::Shutdown {});
    assert!(w.exit().success());
    // Without it, the plain worker, which lists none.
    let mut w = Worker::start(&f);
    let Ok(FromWorker::Ready(ready)) = w.reply() else {
        panic!("no ready");
    };
    assert!(ready.devices.is_empty());
    w.control(ToWorker::Shutdown {});
    assert!(w.exit().success());
    // A script without a GPU worker is refused with the flag.
    let plain = folder("test-gpu-none", "{}");
    let w = Worker::start_with(&plain, &["--test-gpu"]);
    assert!(!w.exit().success());
}
