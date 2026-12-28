//! The worker's speech engine (isolate-speech-engine design 1, 7): Whisper and Silero VAD through transcribe.cpp,
//! with the model cache. It keeps one Whisper model and one voice activity model across jobs, each keyed by its file's
//! identity, device and thread count (the voice activity model by its file alone: it always runs on the CPU with one
//! thread); a `load` with the key that is loaded costs nothing, another key drops the old model first, so two never
//! share memory. A load whose file fails is answered once more with the same message without reading it again, as
//! the service's worker thread did, since the service loads at the start of a dictation and again before `begin`.

use std::fs::{File, Metadata};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use earful_engine_ipc::message::{Backend, Begin, FileKey, Load, Loaded, Piece, Role, Span};

use crate::vad::{Detector, VadError};
use crate::whisper::{Whisper, run_options, run_outcome, segments};
use crate::{Cancel, Engine, Outcome, RunError};

/// Turns transcribe.cpp's and ggml's log off, once per process, before the first model call: the library's lines can
/// hold fragments of the transcript, which nothing may log (speech-transcription spec). `clippy.toml` bans turning it
/// on.
pub fn quiet_logging() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(transcribe_cpp::disable_logging);
}

/// What a model is cached by: the file's identity, the device and the thread count (design 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Key {
    file: FileKey,
    device: Option<u32>,
    threads: u32,
}

impl Key {
    fn of(load: &Load) -> Self {
        match load.role {
            Role::Whisper => Key {
                file: load.file,
                device: load.device,
                threads: load.threads,
            },
            Role::Vad => Key {
                file: load.file,
                device: None,
                threads: VAD_THREADS,
            },
        }
    }
}

/// The voice activity model's threads, whatever `load` says: it is small (about 1 ms per second of audio on one
/// core), and so the service's worker thread ran it.
const VAD_THREADS: u32 = 1;

/// A file's identity as `load` names it (`OpenModel` in the service).
pub fn key_of(m: &Metadata) -> FileKey {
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

/// Whether `file` is a regular file with the identity `load` names; checked before the engine reads it, and again
/// after, so the model in memory is the file the service checked, at the size it checked.
fn is_named(file: &File, load: &Load) -> Result<(), String> {
    let m = file
        .metadata()
        .map_err(|e| format!("cannot read the file's identity: {e}"))?;
    if !m.file_type().is_file() {
        return Err("not a regular file".into());
    }
    if key_of(&m) != load.file {
        return Err("not the file the load names, or it changed".into());
    }
    Ok(())
}

/// Counts for tests: files the engine read, models loaded, Whisper runs started, and runs a cancel stopped inside
/// the engine.
#[derive(Debug, Default)]
pub struct Stats {
    pub reads: AtomicU64,
    pub loads: AtomicU64,
    pub vad_loads: AtomicU64,
    pub inferences: AtomicU64,
    pub aborts: AtomicU64,
}

impl Stats {
    pub fn get(counter: &AtomicU64) -> u64 {
        counter.load(Ordering::SeqCst)
    }
}

/// Whisper and the voice activity model, each loaded on demand and kept.
#[derive(Default)]
pub struct Transcribe {
    whisper: Option<(Key, Whisper)>,
    vad: Option<(Key, Detector)>,
    /// The last load of each role that failed after its file was read, and why: Whisper's, the voice activity
    /// model's.
    failed: [Option<(Key, String)>; 2],
    stats: Arc<Stats>,
    /// The devices `ready` listed, which a `load` names by index (design 8): none in a CPU build.
    devices: Vec<transcribe_cpp::Device>,
}

impl Transcribe {
    pub fn new(devices: Vec<transcribe_cpp::Device>) -> Self {
        quiet_logging();
        Self {
            devices,
            ..Self::default()
        }
    }

    /// The counts, shared: a test holds them while the engine runs on the worker's thread.
    pub fn stats(&self) -> Arc<Stats> {
        Arc::clone(&self.stats)
    }
}

/// How the engine reads the open file the service sent: its descriptor's path.
fn source(file: &File) -> String {
    format!("/proc/self/fd/{}", file.as_raw_fd())
}

/// A model `read` from the open file of `load`, checked to be that file before and after the read.
fn read<T>(
    load: &Load,
    file: &File,
    read: impl FnOnce(&str) -> Result<T, String>,
) -> Result<T, String> {
    is_named(file, load)?;
    let model = read(&source(file))?;
    is_named(file, load).map_err(|e| format!("the file changed while it was loaded ({e})"))?;
    Ok(model)
}

impl Transcribe {
    /// The model for `load`, from the cache or read from `file`; a failure after the read is remembered once.
    fn load_model(&mut self, load: &Load, file: OwnedFd) -> Result<bool, String> {
        let key = Key::of(load);
        match load.role {
            Role::Whisper => {
                if let Some((k, w)) = &self.whisper
                    && *k == key
                {
                    return Ok(w.multilingual);
                }
            }
            Role::Vad => {
                if self.vad.as_ref().is_some_and(|(k, _)| *k == key) {
                    return Ok(false);
                }
            }
        }
        let slot = match load.role {
            Role::Whisper => 0,
            Role::Vad => 1,
        };
        if let Some((k, message)) = self.failed[slot].take()
            && k == key
        {
            return Err(message);
        }
        let file = File::from(file);
        // Checked before the old model goes: a wrong file leaves the cache as it was.
        is_named(&file, load)?;
        let threads = i32::try_from(key.threads).unwrap_or(i32::MAX).max(1);
        // Drop the old model first, so two never share memory.
        let result = match load.role {
            Role::Whisper => {
                self.whisper = None;
                self.stats.reads.fetch_add(1, Ordering::SeqCst);
                let device = match key.device {
                    None => None,
                    Some(i) => Some(
                        usize::try_from(i)
                            .ok()
                            .and_then(|i| self.devices.get(i))
                            .ok_or_else(|| format!("it has no device {i}"))?,
                    ),
                };
                read(load, &file, |source| Whisper::load(source, threads, device)).map(|whisper| {
                    self.stats.loads.fetch_add(1, Ordering::SeqCst);
                    let multilingual = whisper.multilingual;
                    self.whisper = Some((key, whisper));
                    multilingual
                })
            }
            Role::Vad => {
                self.vad = None;
                self.stats.reads.fetch_add(1, Ordering::SeqCst);
                read(load, &file, |source| Detector::load(source, threads)).map(|detector| {
                    self.stats.vad_loads.fetch_add(1, Ordering::SeqCst);
                    self.vad = Some((key, detector));
                    false
                })
            }
        };
        if let Err(message) = &result {
            self.failed[slot] = Some((key, message.clone()));
        }
        result
    }
}

impl Engine for Transcribe {
    fn load(&mut self, load: &Load, file: OwnedFd) -> Result<Loaded, String> {
        // The descriptor closes when the load ends.
        let multilingual = self.load_model(load, file)?;
        // A Whisper model on the GPU says so; the voice activity model, and a load on the GPU that failed and was
        // done on the CPU instead, say CPU (design 8).
        let on_gpu =
            load.role == Role::Whisper && self.whisper.as_ref().is_some_and(|(_, w)| w.on_gpu);
        Ok(Loaded {
            role: load.role,
            file: load.file,
            backend: if on_gpu {
                Backend::Vulkan
            } else {
                Backend::Cpu
            },
            multilingual,
        })
    }

    fn run(&mut self, job: &Begin, audio: &[i16], cancel: &Cancel) -> Result<Outcome, RunError> {
        if cancel.is_cancelled() {
            return Err(RunError::Cancelled);
        }
        let audio: Vec<f32> = audio
            .iter()
            .map(|&s| f32::from(s) / f32::from(i16::MAX))
            .collect();
        let span = if job.vad {
            let (_, detector) = self
                .vad
                .as_mut()
                .ok_or_else(|| RunError::Failed("no voice activity model is loaded".into()))?;
            match detector.speech_span(&audio, || cancel.is_cancelled()) {
                Ok(None) => return Ok(Outcome::NoSpeech),
                Ok(Some(span)) => span,
                Err(VadError::Cancelled) => return Err(RunError::Cancelled),
                Err(VadError::Failed(message)) => {
                    return Err(RunError::Failed(format!(
                        "voice detection failed: {message}"
                    )));
                }
            }
        } else {
            0..audio.len()
        };
        let (_, whisper) = self
            .whisper
            .as_mut()
            .ok_or_else(|| RunError::Failed("no Whisper model is loaded".into()))?;
        let options = run_options(job.language.as_deref(), job.prompt.as_deref());
        // Cancel through the engine's own token, which transcribe.cpp polls between encoder and decoder steps.
        whisper.session.set_cancel_token(cancel.engine());
        if cancel.is_cancelled() {
            whisper.session.clear_cancel_token();
            return Err(RunError::Cancelled);
        }
        self.stats.inferences.fetch_add(1, Ordering::SeqCst);
        let result = whisper.session.run(&audio[span.clone()], &options);
        let aborted = whisper.session.was_aborted();
        whisper.session.clear_cancel_token();
        if cancel.is_cancelled() {
            // A cancelled run returns a partial transcript, which is dropped.
            if aborted {
                self.stats.aborts.fetch_add(1, Ordering::SeqCst);
            }
            return Err(RunError::Cancelled);
        }
        let Some(result) = run_outcome(result).map_err(RunError::Failed)? else {
            return Ok(Outcome::NoSpeech);
        };
        let start = span.start as u64;
        Ok(Outcome::Speech {
            span: Span {
                start,
                end: span.end as u64,
            },
            pieces: segments(&result)
                .into_iter()
                .map(|(text, s, e)| Piece {
                    text,
                    start: start + s,
                    end: start + e,
                })
                .collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use earful_engine_ipc::message::Mode;
    use std::fs::File;

    fn key(n: u64) -> FileKey {
        FileKey {
            dev: 1,
            ino: n,
            size: 2,
            ctime: 3,
            ctime_nsec: 4,
            mtime: 5,
            mtime_nsec: 6,
        }
    }

    fn load(role: Role) -> Load {
        Load {
            role,
            file: key(1),
            device: None,
            threads: 1,
        }
    }

    fn not_a_model() -> OwnedFd {
        OwnedFd::from(File::open(std::env::current_exe().unwrap()).unwrap())
    }

    fn begin(vad: bool) -> Begin {
        Begin {
            job: 1,
            mode: Mode::Whole,
            language: Some("en".into()),
            prompt: None,
            vad,
        }
    }

    /// `file` and its identity, as the service names it in `load`.
    fn named(file: File) -> (FileKey, OwnedFd) {
        let key = key_of(&file.metadata().unwrap());
        (key, OwnedFd::from(file))
    }

    fn load_of(role: Role, file: FileKey) -> Load {
        Load { file, ..load(role) }
    }

    #[test]
    fn a_load_is_refused_unless_its_descriptor_is_the_file_it_names() {
        let mut t = Transcribe::new(vec![]);
        let exe = || File::open(std::env::current_exe().unwrap()).unwrap();
        for role in [Role::Whisper, Role::Vad] {
            // Another file's identity, or the same file at another size.
            let message = t.load(&load(role), not_a_model()).unwrap_err();
            assert!(message.contains("not the file"), "{message}");
            let (mut key, fd) = named(exe());
            key.size += 1;
            let message = t.load(&load_of(role, key), fd).unwrap_err();
            assert!(message.contains("not the file"), "{message}");
            // Not a regular file: a device would block or never end.
            let (key, fd) = named(File::open("/dev/null").unwrap());
            let message = t.load(&load_of(role, key), fd).unwrap_err();
            assert!(message.contains("not a regular file"), "{message}");
        }
        assert_eq!(
            Stats::get(&t.stats().reads),
            0,
            "the engine read none of them"
        );
    }

    #[test]
    fn a_failed_load_is_reported_once_more_for_the_same_file_without_reading_it_again() {
        let mut t = Transcribe::new(vec![]);
        let stats = t.stats();
        let exe = || File::open(std::env::current_exe().unwrap()).unwrap();
        for role in [Role::Whisper, Role::Vad] {
            let reads = Stats::get(&stats.reads);
            let (key, fd) = named(exe());
            let first = t.load(&load_of(role, key), fd).unwrap_err();
            assert!(!first.is_empty());
            // The preload failed; the load before `begin` gets the same answer without a second read.
            let (key, fd) = named(exe());
            assert_eq!(t.load(&load_of(role, key), fd).unwrap_err(), first);
            assert_eq!(Stats::get(&stats.reads), reads + 1);
            // Then the next load tries again (the file may have been replaced).
            let (key, fd) = named(exe());
            assert!(t.load(&load_of(role, key), fd).is_err());
            assert_eq!(Stats::get(&stats.reads), reads + 2);
        }
        assert_eq!(Stats::get(&stats.loads) + Stats::get(&stats.vad_loads), 0);
    }

    #[test]
    fn each_role_remembers_its_own_failed_load() {
        let mut t = Transcribe::new(vec![]);
        let stats = t.stats();
        let exe = || File::open(std::env::current_exe().unwrap()).unwrap();
        let mut fail = |role| {
            let (key, fd) = named(exe());
            t.load(&load_of(role, key), fd).unwrap_err()
        };
        // A Whisper load fails, then a voice activity load in between: each is answered again without a read.
        let whisper = fail(Role::Whisper);
        let vad = fail(Role::Vad);
        assert_eq!(Stats::get(&stats.reads), 2);
        assert_eq!(fail(Role::Whisper), whisper);
        assert_eq!(fail(Role::Vad), vad);
        assert_eq!(Stats::get(&stats.reads), 2);
    }

    #[test]
    fn a_job_needs_its_models_loaded() {
        let mut t = Transcribe::new(vec![]);
        let cancel = Cancel::new();
        let speechlike: Vec<i16> = (0..16_000).map(|i| ((i % 64) * 200) as i16).collect();
        assert!(matches!(
            t.run(&begin(true), &speechlike, &cancel),
            Err(RunError::Failed(m)) if m.contains("voice activity")
        ));
        assert!(matches!(
            t.run(&begin(false), &speechlike, &cancel),
            Err(RunError::Failed(m)) if m.contains("Whisper")
        ));
        // A cancelled job does not get as far.
        cancel.cancel();
        assert_eq!(
            t.run(&begin(true), &speechlike, &cancel),
            Err(RunError::Cancelled)
        );
    }
}
