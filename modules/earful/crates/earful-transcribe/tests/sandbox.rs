//! The worker's first steps (task 3.2, isolate-speech-engine design 2 and 3), seen from outside through its real
//! binary: a session of its own, tied to the service, no new privileges, no core dump and not dumpable, and a clean
//! environment. Each test waits for the worker's `ready`, sent after those steps. Inherited descriptors are tested in
//! `descriptors.rs`, alone in its process.
#![cfg(feature = "test-mode")]

mod common;

use std::fs::File;
use std::io::{BufRead, BufReader, ErrorKind};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::process::{Command, Stdio};

use common::{Reaped, Script, WORKER, ready, script, shutdown};
use earful_engine_ipc::FromWorker;
use earful_engine_ipc::ToWorker;
use earful_engine_ipc::frame::{Kind, write_frame};
use earful_engine_ipc::message::Confined;
use rustix::process::{Pid, Signal, WaitOptions, set_child_subreaper, waitpid};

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
    // This test process becomes the subreaper, so once the shell is gone the worker is its child and it can wait for
    // the worker's end: killed by the death signal, or, if the signal did not come, exited after `shutdown`. It fails
    // either way rather than hang.
    set_child_subreaper(Pid::from_raw(i32::try_from(std::process::id()).unwrap())).unwrap();
    let file = script("parent");
    let (mut socket, theirs) = UnixStream::pair().unwrap();
    let (pid_out, pid_writer) = std::io::pipe().unwrap();
    // The shell stands in for the service: it starts the worker with its own pid, prints the worker's, and waits.
    let shell = Command::new("/bin/sh")
        .arg("-c")
        .arg(r#"exec 3<&0; /usr/bin/env -i "$0" --service-pid $$ --test-script "$1" 0<&3 3<&- >/dev/null & echo $!; exec 3<&- >/dev/null; wait"#)
        .arg(WORKER)
        .arg(&file.file)
        .env_clear()
        .stdin(Stdio::from(OwnedFd::from(theirs)))
        .stdout(Stdio::from(pid_writer))
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut shell = Reaped(shell);
    let mut line = String::new();
    BufReader::new(pid_out).read_line(&mut line).unwrap();
    let worker = Pid::from_raw(line.trim().parse().unwrap()).unwrap();
    assert!(matches!(ready(&mut socket), FromWorker::Ready(_)));

    // The kernel sends the death signal while the shell exits, before it can be reaped: once `wait` returns, the
    // worker's `SIGKILL` is pending, and it never gets to act on the `shutdown`.
    shell.0.kill().unwrap();
    shell.0.wait().unwrap();
    let _ = write_frame(&mut socket, Kind::Control, &ToWorker::Shutdown {}.to_body());
    let (_, status) = waitpid(Some(worker), WaitOptions::empty())
        .unwrap()
        .unwrap();
    assert_eq!(
        status.terminating_signal(),
        Some(Signal::KILL.as_raw()),
        "the worker outlived the service: {status:?}"
    )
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

/// The self-test's lines (`<name>: ok` or `<name>: errno <n>`), by name.
fn self_test() -> std::collections::HashMap<String, String> {
    let (_socket, theirs) = UnixStream::pair().unwrap();
    let out = Command::new(WORKER)
        .arg("--service-pid")
        .arg(std::process::id().to_string())
        .arg("--self-test")
        .env_clear()
        .stdin(Stdio::from(OwnedFd::from(theirs)))
        .stderr(Stdio::inherit())
        .output()
        .unwrap();
    assert!(out.status.success(), "{:?}", out.status);
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|l| {
            let (name, result) = l.split_once(": ").unwrap();
            (name.to_string(), result.to_string())
        })
        .collect()
}

#[test]
fn the_filter_refuses_what_the_worker_must_not_do_and_allows_the_rest() {
    let results = self_test();
    let eperm = format!("errno {}", libc::EPERM);
    for refused in [
        "tcp socket",
        "udp socket",
        "unix socket",
        "socket pair",
        "sendmsg on its channel",
        "run /bin/true",
        "create a file",
        "open for writing",
        "rename",
        "make a folder",
        "set an attribute",
        "signal the service",
        "signal its process group",
        "set the service's limits",
        "make itself dumpable",
    ] {
        assert_eq!(results.get(refused), Some(&eperm), "{refused}: {results:?}");
    }
    // No controlling terminal (setsid), so no /dev/tty.
    assert_eq!(
        results.get("open /dev/tty"),
        Some(&format!("errno {}", libc::ENXIO)),
        "{results:?}"
    );
    for allowed in ["signal itself", "read a file", "start a thread"] {
        assert_eq!(
            results.get(allowed).map(String::as_str),
            Some("ok"),
            "{allowed}: {results:?}"
        );
    }
    assert_eq!(results.len(), 19, "{results:?}");
}

#[test]
fn ready_reports_the_filter() {
    let file = script("ready");
    let (mut socket, theirs) = UnixStream::pair().unwrap();
    let child = Command::new(WORKER)
        .arg("--service-pid")
        .arg(std::process::id().to_string())
        .arg("--test-script")
        .arg(&file.file)
        .env_clear()
        .stdin(Stdio::from(OwnedFd::from(theirs)))
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let mut child = Reaped(child);
    let FromWorker::Ready(ready) = ready(&mut socket) else {
        panic!("not ready")
    };
    for confined in [Confined::Syscalls, Confined::Writes] {
        assert!(ready.sandbox.confined.contains(&confined), "{ready:?}");
    }
    shutdown(&mut socket);
    assert!(child.0.wait().unwrap().success());
}
