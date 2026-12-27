//! What the sandbox tests share: the worker binary, a test script, a child that is reaped, and the channel's first
//! and last messages.

use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::Child;

use earful_engine_ipc::frame::{Kind, write_frame};
use earful_engine_ipc::{Checker, FromWorker, ToWorker};

pub const WORKER: &str = env!("CARGO_BIN_EXE_earful-transcribe");

/// A test script in a folder of its own, removed when the test ends.
pub struct Script {
    pub dir: PathBuf,
    pub file: PathBuf,
}

impl Drop for Script {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub fn script(name: &str) -> Script {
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
pub struct Reaped(pub Child);

impl Drop for Reaped {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn ready(socket: &mut UnixStream) -> FromWorker {
    Checker::new(env!("CARGO_PKG_VERSION"), false)
        .read(socket)
        .unwrap()
}

pub fn shutdown(socket: &mut UnixStream) {
    write_frame(socket, Kind::Control, &ToWorker::Shutdown {}.to_body()).unwrap();
}
