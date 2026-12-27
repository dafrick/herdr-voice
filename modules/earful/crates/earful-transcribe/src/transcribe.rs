//! The worker's speech engine (isolate-speech-engine design 1, 7): Whisper and Silero VAD through transcribe.cpp,
//! with the model cache. It keeps one Whisper model and one voice activity model across jobs, each keyed by its file's
//! identity, device and thread count; a `load` with the key that is loaded costs nothing, another key drops the old
//! model first, so two never share memory.

use std::os::fd::{AsRawFd, OwnedFd};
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
        Key {
            file: load.file,
            device: load.device,
            threads: load.threads,
        }
    }
}

/// Counts for tests: models loaded, Whisper runs started, and runs a cancel stopped inside the engine.
#[derive(Debug, Default)]
pub struct Stats {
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
    stats: Arc<Stats>,
}

impl Transcribe {
    pub fn new() -> Self {
        quiet_logging();
        Self::default()
    }

    /// The counts, shared: a test holds them while the engine runs on the worker's thread.
    pub fn stats(&self) -> Arc<Stats> {
        Arc::clone(&self.stats)
    }
}

/// How the engine reads the open file the service sent: its descriptor's path.
fn source(file: &OwnedFd) -> String {
    format!("/proc/self/fd/{}", file.as_raw_fd())
}

fn threads(load: &Load) -> i32 {
    i32::try_from(load.threads).unwrap_or(i32::MAX).max(1)
}

impl Engine for Transcribe {
    fn load(&mut self, load: &Load, file: OwnedFd) -> Result<Loaded, String> {
        let key = Key::of(load);
        let loaded = |multilingual| Loaded {
            role: load.role,
            file: load.file,
            // This build has no GPU: a load onto one lands on the CPU, as after a failed GPU load (design 8).
            backend: Backend::Cpu,
            multilingual,
        };
        match load.role {
            Role::Whisper => {
                if let Some((k, w)) = &self.whisper
                    && *k == key
                {
                    return Ok(loaded(w.multilingual));
                }
                // Drop the old model first, so two never share memory.
                self.whisper = None;
                let whisper = Whisper::load(&source(&file), threads(load))?;
                self.stats.loads.fetch_add(1, Ordering::SeqCst);
                let multilingual = whisper.multilingual;
                self.whisper = Some((key, whisper));
                Ok(loaded(multilingual))
            }
            Role::Vad => {
                if self.vad.as_ref().is_some_and(|(k, _)| *k == key) {
                    return Ok(loaded(false));
                }
                self.vad = None;
                let detector = Detector::load(&source(&file), threads(load))?;
                self.stats.vad_loads.fetch_add(1, Ordering::SeqCst);
                self.vad = Some((key, detector));
                Ok(loaded(false))
            }
        }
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

    #[test]
    fn a_file_that_is_not_a_model_fails_to_load_and_the_next_load_tries_again() {
        let mut t = Transcribe::new();
        for role in [Role::Whisper, Role::Vad] {
            for _ in 0..2 {
                let message = t.load(&load(role), not_a_model()).unwrap_err();
                assert!(!message.is_empty());
            }
        }
        let stats = t.stats();
        assert_eq!(Stats::get(&stats.loads) + Stats::get(&stats.vad_loads), 0);
    }

    #[test]
    fn a_job_needs_its_models_loaded() {
        let mut t = Transcribe::new();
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
