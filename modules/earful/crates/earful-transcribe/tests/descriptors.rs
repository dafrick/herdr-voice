//! Descriptors leaked into the worker on purpose are closed (task 3.2, isolate-speech-engine design 2). Alone in its
//! test process: a process another test spawned would hold copies of these descriptors until its `exec`, and the
//! check below would see them as open.
#![cfg(feature = "test-mode")]

mod common;

use std::io::Read;
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::process::{Command, Stdio};

use common::{Reaped, WORKER, ready, script, shutdown};
use earful_engine_ipc::FromWorker;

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
        .arg(r#"exec 5<"$0" 7>&1 8>&2 >/dev/null 2>/dev/null; exec /usr/bin/env -i "$0" --service-pid "$1" --models "$3" --test-script "$2""#)
        .arg(WORKER)
        .arg(std::process::id().to_string())
        .arg(&file.file)
        .arg(&file.dir)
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
