//! The worker's first steps (task 3.2, isolate-speech-engine design 2 and 3), seen from outside through its real
//! binary: inherited descriptors closed, a session of its own, tied to the service, no new privileges, no core dump
//! and not dumpable, and a clean environment. Each test waits for the worker's `ready`, sent after those steps.
#![cfg(feature = "test-mode")]

use std::fs::File;
use std::io::{ErrorKind, Read};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};

use earful_engine_ipc::frame::{Kind, write_frame};
use earful_engine_ipc::{Checker, FromWorker, ToWorker};

const WORKER: &str = env!("CARGO_BIN_EXE_earful-transcribe");

/// A test script in a folder of its own, removed when the test ends.
struct Script {
    dir: PathBuf,
    file: PathBuf,
}

impl Drop for Script {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn script(name: &str) -> Script {
    let dir = std::env::temp_dir().join(format!("earful-sandbox-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("script.json");
    std::fs::write(
        &file,
        r#"{"version": 1, "transcripts": [{"result": "text", "text": "hello"}]}"#,
    )
    .unwrap();
    Script { dir, file }
}

/// A child killed and reaped if a test fails before it exits.
struct Reaped(Child);

impl Drop for Reaped {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn ready(socket: &mut UnixStream) -> FromWorker {
    Checker::new(env!("CARGO_PKG_VERSION"), false)
        .read(socket)
        .unwrap()
}

fn shutdown(socket: &mut UnixStream) {
    write_frame(socket, Kind::Control, &ToWorker::Shutdown {}.to_body()).unwrap();
}

/// The worker started directly by this test process, with the clean environment of design 3.
fn start(script: &Script) -> (Reaped, UnixStream) {
    let (mut socket, theirs) = UnixStream::pair().unwrap();
    let child = Command::new(WORKER)
        .arg("--service-pid")
        .arg(std::process::id().to_string())
        .arg("--test-script")
        .arg(&script.file)
        .env_clear()
        .stdin(Stdio::from(OwnedFd::from(theirs)))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let child = Reaped(child);
    assert!(matches!(ready(&mut socket), FromWorker::Ready(_)));
    (child, socket)
}

fn proc_file(pid: u32, name: &str) -> String {
    std::fs::read_to_string(format!("/proc/{pid}/{name}")).unwrap()
}

#[test]
fn descriptors_leaked_into_the_worker_are_closed() {
    let file = script("leak");
    let (mut socket, theirs) = UnixStream::pair().unwrap();
    // Two sockets' ends, each with its other end here: once every copy of one is closed, a read here sees the end of
    // the stream, and while one is open it would block. The shell leaks them into the worker without close-on-exec
    // as descriptors 7 and 8, with a file as 5, and execs it, so the worker's parent is this process.
    let (mut first, first_leaked) = UnixStream::pair().unwrap();
    let (mut second, second_leaked) = UnixStream::pair().unwrap();
    let child = Command::new("/bin/sh")
        .arg("-c")
        .arg(r#"exec 5<"$0" 7>&1 8>&2 >/dev/null 2>/dev/null; exec /usr/bin/env -i "$0" --service-pid "$1" --test-script "$2""#)
        .arg(WORKER)
        .arg(std::process::id().to_string())
        .arg(&file.file)
        .env_clear()
        .stdin(Stdio::from(OwnedFd::from(theirs)))
        .stdout(Stdio::from(OwnedFd::from(first_leaked)))
        .stderr(Stdio::from(OwnedFd::from(second_leaked)))
        .spawn()
        .unwrap();
    let mut child = Reaped(child);
    assert!(matches!(ready(&mut socket), FromWorker::Ready(_)));

    for (n, peer) in [(7, &mut first), (8, &mut second)] {
        peer.set_nonblocking(true).unwrap();
        let mut buf = [0u8; 16];
        match peer.read(&mut buf) {
            Ok(0) => {}
            other => panic!("descriptor {n} is still open in the worker: {other:?}"),
        }
    }

    shutdown(&mut socket);
    assert!(child.0.wait().unwrap().success());
}

#[test]
fn the_worker_has_a_session_of_its_own_no_new_privileges_and_no_core_dump() {
    let file = script("steps");
    let (mut child, mut socket) = start(&file);
    let pid = child.0.id();

    // `/proc/<pid>/stat`: the session is the sixth field, after the command name in parentheses.
    let stat = proc_file(pid, "stat");
    let fields: Vec<&str> = stat[stat.rfind(')').unwrap() + 2..].split(' ').collect();
    assert_eq!(fields[3], pid.to_string(), "its session: {stat}");

    let status = proc_file(pid, "status");
    assert!(
        status.lines().any(|l| l == "NoNewPrivs:\t1"),
        "no new privileges: {status}"
    );

    let limits = proc_file(pid, "limits");
    let core = limits
        .lines()
        .find(|l| l.starts_with("Max core file size"))
        .unwrap();
    assert_eq!(
        core.split_whitespace().collect::<Vec<_>>()[4..6],
        ["0", "0"],
        "{core}"
    );

    // Not dumpable: a process of the same user may not read its environment.
    let environ = File::open(format!("/proc/{pid}/environ")).unwrap_err();
    assert_eq!(environ.kind(), ErrorKind::PermissionDenied, "{environ}");

    shutdown(&mut socket);
    assert!(child.0.wait().unwrap().success());
}

#[test]
fn the_worker_dies_with_the_service() {
    let file = script("parent");
    let (mut socket, theirs) = UnixStream::pair().unwrap();
    let (mut stderr, stderr_writer) = std::io::pipe().unwrap();
    // The shell stands in for the service: it starts the worker with its own pid and waits. Once the worker is ready,
    // the shell is killed; the worker gets the death signal, and its stderr, the pipe's last open end, closes.
    let shell = Command::new("/bin/sh")
        .arg("-c")
        .arg(r#"exec 3<&0; /usr/bin/env -i "$0" --service-pid $$ --test-script "$1" 0<&3 3<&- & exec 3<&-; wait"#)
        .arg(WORKER)
        .arg(&file.file)
        .env_clear()
        .stdin(Stdio::from(OwnedFd::from(theirs)))
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr_writer))
        .spawn()
        .unwrap();
    let mut shell = Reaped(shell);
    assert!(matches!(ready(&mut socket), FromWorker::Ready(_)));

    shell.0.kill().unwrap();
    shell.0.wait().unwrap();
    let mut rest = Vec::new();
    stderr.read_to_end(&mut rest).unwrap();
    let mut buf = [0u8; 16];
    assert_eq!(
        socket.read(&mut buf).unwrap(),
        0,
        "the worker still holds its channel"
    );
}

/// The worker's exit code and stderr when it refuses to start.
fn refusal(args: &[&str], env: &[(&str, &str)]) -> (Option<i32>, String) {
    let out = Command::new(WORKER)
        .args(args)
        .env_clear()
        .envs(env.iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .output()
        .unwrap();
    (
        out.status.code(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn a_worker_started_by_another_process_refuses_to_run() {
    let file = script("not-parent");
    let script = file.file.to_str().unwrap();
    // pid 1 is never this test.
    let (code, stderr) = refusal(&["--service-pid", "1", "--test-script", script], &[]);
    assert_eq!(code, Some(1));
    assert!(stderr.contains("not the service"), "{stderr}");
}

#[test]
fn a_worker_with_environment_variables_refuses_to_run() {
    let file = script("env");
    let script = file.file.to_str().unwrap();
    let pid = std::process::id().to_string();
    for var in [
        "TRANSCRIBE_DUMP_DIR",
        "LD_PRELOAD",
        "DBUS_SESSION_BUS_ADDRESS",
        "HOME",
    ] {
        let (code, stderr) = refusal(
            &["--service-pid", &pid, "--test-script", script],
            &[(var, "")],
        );
        assert_eq!(code, Some(1), "{var}");
        assert!(stderr.contains(var), "{var}: {stderr}");
    }
}

#[test]
fn the_service_pid_is_required() {
    let file = script("no-pid");
    let script = file.file.to_str().unwrap();
    assert_eq!(refusal(&["--test-script", script], &[]).0, Some(2));
    assert_eq!(
        refusal(&["--service-pid", "x", "--test-script", script], &[]).0,
        Some(2)
    );
    assert_eq!(refusal(&["--service-pid"], &[]).0, Some(2));
}
