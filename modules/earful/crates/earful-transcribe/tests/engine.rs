//! The real engine through the real worker binary, confined: Landlock on where the kernel has it, with the models'
//! folder as the one it may read, and its system call filter on, the models handed over as open files (task 3.2,
//! design 2a, 4). Runs in `just model-test`, with `EARFUL_MODEL_TEST=1` and the models it fetched to
//! `$XDG_CACHE_HOME/earful-test-models`; skipped otherwise.
#![cfg(not(feature = "test-mode"))]

use std::fs::File;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use earful_engine_ipc::audio::MAX_SAMPLES;
use earful_engine_ipc::fd::send_load;
use earful_engine_ipc::frame::{Kind, write_frame};
use earful_engine_ipc::message::{Begin, Confined, FileKey, Load, Mode, Role};
use earful_engine_ipc::{Audio, Checker, FromWorker, ToWorker};

const WORKER: &str = env!("CARGO_BIN_EXE_earful-transcribe");
/// The word `speech.wav` holds, as in the service's model tests.
const FIXTURE_WORD: &str = "recording";

/// The models, `None` (and a note why) when model tests are off.
fn models() -> Option<(PathBuf, PathBuf)> {
    if std::env::var_os("EARFUL_MODEL_TEST").is_none_or(|v| v != "1") {
        eprintln!(
            "skipped: set EARFUL_MODEL_TEST=1 and run `just model-test` to run the real-engine worker test"
        );
        return None;
    }
    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .expect("XDG_CACHE_HOME or HOME")
        .join("earful-test-models");
    let model = |name: &str| {
        let path = cache.join(name);
        assert!(
            path.is_file(),
            "{} is missing: `just model-test` fetches it",
            path.display()
        );
        path
    };
    Some((model("ggml-tiny.bin"), model("ggml-silero-v6.2.0.bin")))
}

/// A 16 kHz mono 16-bit WAV file's samples.
fn wav(path: &Path) -> Vec<i16> {
    let bytes = std::fs::read(path).unwrap();
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
        if &bytes[at..at + 4] == b"data" {
            return bytes[at + 8..at + 8 + size]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|s| i16::from_le_bytes(*s))
                .collect();
        }
        at += 8 + size + size % 2;
    }
    panic!("no data chunk in {}", path.display());
}

fn key(file: &File) -> FileKey {
    let m = file.metadata().unwrap();
    FileKey {
        dev: m.dev(),
        ino: m.ino(),
        size: m.size(),
        ctime: m.ctime(),
        ctime_nsec: m.ctime_nsec(),
        mtime: m.mtime(),
        mtime_nsec: m.mtime_nsec(),
    }
}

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
    fn reply(&mut self) -> FromWorker {
        self.checker.read(&mut self.socket).unwrap()
    }

    fn control(&mut self, message: ToWorker) {
        write_frame(&mut self.socket, Kind::Control, &message.to_body()).unwrap();
    }

    fn load(&mut self, role: Role, path: &Path, threads: u32) -> FromWorker {
        let file = File::open(path).unwrap();
        let file_key = key(&file);
        self.checker.sent_load(role, file_key, None).unwrap();
        let load = ToWorker::Load(Load {
            role,
            file: file_key,
            device: None,
            threads,
        });
        send_load(&self.socket, &load, file.as_fd()).unwrap();
        self.reply()
    }
}

#[test]
fn the_confined_worker_transcribes_with_the_real_engine() {
    let Some((tiny, vad)) = models() else {
        return;
    };
    let (socket, theirs) = UnixStream::pair().unwrap();
    let child = Command::new(WORKER)
        .arg("--service-pid")
        .arg(std::process::id().to_string())
        .arg("--models")
        .arg(tiny.parent().unwrap())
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
    let FromWorker::Ready(ready) = w.reply() else {
        panic!("not ready");
    };
    assert!(
        ready.sandbox.confined.contains(&Confined::Syscalls),
        "{ready:?}"
    );
    // With Landlock, the engine reads the model through `/proc/self/fd/<n>`, which the kernel checks against the
    // file's real place: the models folder (design 4).
    let landlock = std::fs::read_to_string("/sys/kernel/security/lsm")
        .unwrap()
        .trim()
        .split(',')
        .any(|module| module == "landlock");
    assert_eq!(
        ready.sandbox.confined.contains(&Confined::Reads),
        landlock,
        "{ready:?}"
    );
    assert!(matches!(w.load(Role::Vad, &vad, 1), FromWorker::Loaded(_)));
    assert!(matches!(
        w.load(Role::Whisper, &tiny, 2),
        FromWorker::Loaded(_)
    ));

    let begin = Begin {
        job: 1,
        mode: Mode::Whole,
        language: Some("en".into()),
        prompt: None,
        vad: true,
    };
    w.checker.sent_begin(&begin).unwrap();
    w.control(ToWorker::Begin(begin));
    let audio =
        wav(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/models/fixtures/speech.wav"));
    for (seq, chunk) in audio.chunks(MAX_SAMPLES).enumerate() {
        let seq = seq as u32;
        w.checker.sent_audio(1, seq, chunk.len()).unwrap();
        let body = Audio {
            job: 1,
            seq,
            samples: chunk.to_vec(),
        }
        .encode()
        .unwrap();
        write_frame(&mut w.socket, Kind::Audio, &body).unwrap();
    }
    w.checker.sent_finish(1).unwrap();
    w.control(ToWorker::Finish { job: 1 });
    let mut text = String::new();
    while w.checker.running(1) {
        match w.reply() {
            FromWorker::Segment(segment) => {
                text.extend(segment.pieces.iter().map(|p| p.text.as_str()))
            }
            FromWorker::Done { .. } => {}
            other => panic!("{other:?}"),
        }
    }
    assert!(text.to_lowercase().contains(FIXTURE_WORD), "{text}");

    w.control(ToWorker::Shutdown {});
    assert!(w.child.wait().unwrap().success());
}
