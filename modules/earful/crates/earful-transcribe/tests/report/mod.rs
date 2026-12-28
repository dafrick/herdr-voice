//! The report-only mode (task 3.4, isolate-speech-engine design 13), for the test-mode and the release build alike.

use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::path::Path;
use std::process::{Command, Stdio};

use earful_engine_ipc::FromWorker;
use earful_engine_ipc::message::Ready;

/// The worker's report, printed on stdout as one `ready` line, and whether the bytes put on its stdin before it
/// started are still there after it exits, so it never read them.
pub fn report(models: &Path, extra: &[&str]) -> (Ready, bool) {
    let (mut ours, mut writer) = std::io::pipe().unwrap();
    writer.write_all(b"unread").unwrap();
    drop(writer);
    let stdin: OwnedFd = ours.try_clone().unwrap().into();
    let out = Command::new(env!("CARGO_BIN_EXE_earful-transcribe"))
        .arg("--service-pid")
        .arg(std::process::id().to_string())
        .arg("--models")
        .arg(models)
        .args(extra)
        .arg("--report")
        .env_clear()
        .stdin(Stdio::from(stdin))
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let stdout = String::from_utf8(out.stdout).unwrap();
    let [line] = stdout.lines().collect::<Vec<_>>()[..] else {
        panic!("not one line: {stdout:?}")
    };
    let Ok(FromWorker::Ready(ready)) = FromWorker::parse(line.as_bytes()) else {
        panic!("not a ready: {line}")
    };
    let mut left = Vec::new();
    ours.read_to_end(&mut left).unwrap();
    (ready, left == b"unread")
}
