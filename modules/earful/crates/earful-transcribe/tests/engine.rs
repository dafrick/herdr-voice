//! The real engine through the real worker binary, confined: Landlock on where the kernel has it, with the models'
//! folder as the one it may read, and its system call filter on, the models handed over as open files (task 3.2,
//! design 2a, 4). Runs in `just model-test`, with `EARFUL_MODEL_TEST=1` and the models it fetched to
//! `$XDG_CACHE_HOME/earful-test-models`; skipped otherwise. Built with `vulkan`, it is the Vulkan build's test: its
//! environment and shader cache folder (design 3, 8), and the model on each GPU it lists (`just model-test` runs it
//! where `/dev/dri` has a render node).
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

    fn load(&mut self, role: Role, path: &Path, threads: u32, device: Option<u32>) -> FromWorker {
        let file = File::open(path).unwrap();
        let file_key = key(&file);
        self.checker.sent_load(role, file_key, device).unwrap();
        let load = ToWorker::Load(Load {
            role,
            file: file_key,
            device,
            threads,
        });
        send_load(&self.socket, &load, file.as_fd()).unwrap();
        self.reply()
    }

    /// Job `job` on the speech fixture; its text.
    fn transcribe(&mut self, job: u64) -> String {
        let begin = Begin {
            job,
            mode: Mode::Whole,
            language: Some("en".into()),
            prompt: None,
            vad: true,
        };
        self.checker.sent_begin(&begin).unwrap();
        self.control(ToWorker::Begin(begin));
        let audio =
            wav(&Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../tests/models/fixtures/speech.wav"));
        for (seq, chunk) in audio.chunks(MAX_SAMPLES).enumerate() {
            let seq = seq as u32;
            self.checker.sent_audio(job, seq, chunk.len()).unwrap();
            let body = Audio {
                job,
                seq,
                samples: chunk.to_vec(),
            }
            .encode()
            .unwrap();
            write_frame(&mut self.socket, Kind::Audio, &body).unwrap();
        }
        self.checker.sent_finish(job).unwrap();
        self.control(ToWorker::Finish { job });
        let mut text = String::new();
        while self.checker.running(job) {
            match self.reply() {
                FromWorker::Segment(segment) => {
                    text.extend(segment.pieces.iter().map(|p| p.text.as_str()))
                }
                FromWorker::Done { .. } => {}
                other => panic!("{other:?}"),
            }
        }
        text
    }
}

/// The Vulkan worker's environment, as the service gives it (design 3, 8): the loader's variables from this
/// process's, the two layer switches, and the shader cache folder named to the drivers.
fn vulkan_environment(command: &mut Command, cache: &Path) {
    for name in [
        "XDG_DATA_DIRS",
        "XDG_CONFIG_DIRS",
        "VK_DRIVER_FILES",
        "VK_ICD_FILENAMES",
        "VK_ADD_DRIVER_FILES",
        "GGML_VK_VISIBLE_DEVICES",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    command
        .env("VK_LOADER_LAYERS_DISABLE", "~implicit~")
        .env("VK_LOADER_LAYERS_ENABLE", "VK_LAYER_MESA_device_select")
        .env("MESA_SHADER_CACHE_DIR", cache)
        .env("__GL_SHADER_DISK_CACHE_PATH", cache)
        .arg("--shader-cache")
        .arg(cache);
}

#[test]
fn the_confined_worker_transcribes_with_the_real_engine() {
    let Some((tiny, vad)) = models() else {
        return;
    };
    let vulkan = cfg!(feature = "vulkan");
    let render_node = std::fs::read_dir("/dev/dri")
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.starts_with("renderD"))
        });
    if vulkan && !render_node {
        // The Vulkan build refuses to start without one (design 4, condition L3).
        eprintln!("skipped: no GPU render node in /dev/dri");
        return;
    }
    let cache =
        Folder(std::env::temp_dir().join(format!("earful-shader-cache-{}", std::process::id())));
    let (socket, theirs) = UnixStream::pair().unwrap();
    let mut command = Command::new(WORKER);
    command
        .arg("--service-pid")
        .arg(std::process::id().to_string())
        .arg("--models")
        .arg(tiny.parent().unwrap())
        .env_clear();
    if vulkan {
        std::fs::create_dir_all(&cache.0).unwrap();
        vulkan_environment(&mut command, &cache.0);
    }
    let child = command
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
    // The write filter in the CPU build; the Vulkan build writes render nodes and its cache, under Landlock.
    assert_eq!(
        ready.sandbox.confined.contains(&Confined::Writes),
        !vulkan,
        "{ready:?}"
    );
    // With Landlock, the engine reads the model through `/proc/self/fd/<n>`, which the kernel checks against the
    // file's real place: the models folder (design 4). The Vulkan build runs only with it.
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
    assert!(matches!(
        w.load(Role::Vad, &vad, 1, None),
        FromWorker::Loaded(_)
    ));
    assert!(matches!(
        w.load(Role::Whisper, &tiny, 2, None),
        FromWorker::Loaded(_)
    ));
    let text = w.transcribe(1);
    assert!(text.to_lowercase().contains(FIXTURE_WORD), "{text}");

    // Each GPU the Vulkan build lists, confined: the model loads there and gives the same word.
    let gpus: Vec<(u32, String)> = ready
        .devices
        .iter()
        .enumerate()
        .filter(|(_, d)| d.kind == "vulkan" && !d.description.to_lowercase().contains("llvmpipe"))
        .map(|(i, d)| (i as u32, d.description.clone()))
        .collect();
    assert_eq!(!gpus.is_empty(), vulkan, "{:?}", ready.devices);
    for (job, (device, name)) in (2..).zip(&gpus) {
        let FromWorker::Loaded(loaded) = w.load(Role::Whisper, &tiny, 2, Some(*device)) else {
            panic!("{name}: not loaded");
        };
        assert_eq!(
            loaded.backend,
            earful_engine_ipc::message::Backend::Vulkan,
            "{name}"
        );
        let text = w.transcribe(job);
        assert!(text.to_lowercase().contains(FIXTURE_WORD), "{name}: {text}");
        eprintln!("transcribed on {name}: {text}");
    }

    w.control(ToWorker::Shutdown {});
    assert!(w.child.wait().unwrap().success());
    if vulkan {
        // The driver kept its compiled programs in the folder it was given, the one it may write (design 8).
        assert!(walk(&cache.0) > 0, "nothing in the shader cache");
    }
}

/// A folder removed when the test ends, failed or not.
struct Folder(std::path::PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// How many files are beneath `dir`.
fn walk(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| {
            let path = e.path();
            if path.is_dir() { walk(&path) } else { 1 }
        })
        .sum()
}
