//! The `transcribe` stage (ADR 0014, ADR 0015, design 5): 16 kHz mono audio in, text or "no speech" out, behind
//! the [`Transcriber`] trait. [`WhisperTranscriber`] is the real backend; in tests and test mode a
//! [`ScriptedTranscriber`] returns scripted results instead.

mod prompt;
#[cfg(any(test, feature = "test-mode"))]
pub mod script;
pub mod silence;
pub mod vad;
mod whisper;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

pub use prompt::initial_prompt;
#[cfg(any(test, feature = "test-mode"))]
pub use script::{Script, ScriptClipboard, ScriptedTranscriber};
#[cfg(any(test, feature = "test-mode"))]
pub use whisper::TestOptions;
pub use whisper::{WhisperTranscriber, known_language};

/// The language to transcribe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Language {
    /// Detect the spoken language.
    Auto,
    /// An ISO 639-1 code such as `en` or `de`.
    Code(String),
}

impl Language {
    /// Reads the config's `language` value: `auto` or a code.
    pub fn from_config(language: &str) -> Self {
        if language == "auto" {
            Self::Auto
        } else {
            Self::Code(language.to_owned())
        }
    }
}

/// Cancels a transcription: the running inference stops at its next step (whisper's abort callback) and the
/// request returns [`TranscribeError::Cancelled`]. Clones share the flag.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    /// A token not yet cancelled.
    pub fn new() -> Self {
        Self::default()
    }

    /// Cancels the request; it can no longer succeed.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }

    /// Whether [`cancel`](CancelToken::cancel) was called.
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

/// A file's device, inode, size, and change and modification times (seconds, nanoseconds).
pub type FileId = (u64, u64, u64, i64, i64, i64, i64);

/// The identity of the file at `path`, if there is one. The inode alone is not enough: a deleted file's inode is
/// often reused at once, as by a reinstall that removes a damaged file and then downloads a new one; the change
/// time is new for every rename or write.
pub fn file_id(path: &Path) -> Option<FileId> {
    std::fs::metadata(path).ok().map(|m| file_id_of(&m))
}

/// The identity in `meta` (from `File::metadata`, for the file that is open).
pub fn file_id_of(meta: &std::fs::Metadata) -> FileId {
    use std::os::unix::fs::MetadataExt;
    (
        meta.dev(),
        meta.ino(),
        meta.len(),
        meta.ctime(),
        meta.ctime_nsec(),
        meta.mtime(),
        meta.mtime_nsec(),
    )
}

/// Whether the file at `path` starts with GGUF's magic bytes. A file that cannot be read is not: its load fails
/// on its own.
fn is_gguf(path: &Path) -> bool {
    use std::io::Read;
    let mut magic = [0u8; 4];
    std::fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut magic))
        .is_ok_and(|()| &magic == b"GGUF")
}

/// A model file as it was checked against its SHA-256 (harden-dependency-use design 3): its path and the identity
/// of the file that was hashed. A transcriber loads it only while the file at `path` still has that identity: it
/// checks just before every load (a first load, a reload, the voice activity model) and again right after it, and
/// refuses a file that changed since, without parsing it. Every backend goes through [`CheckedFile::unchanged`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedFile {
    /// Where it is.
    pub path: PathBuf,
    /// The identity of the file that was checked; `None` only from [`CheckedFile::unchecked`], which release
    /// builds do not have, so nothing there can load a file no check covers.
    checked: Option<FileId>,
}

impl CheckedFile {
    /// `path`, checked as the file with identity `checked`. Only `Models` makes one in release code, from the
    /// identity it hashed; outside this crate nothing can, so a client of the library cannot claim a check.
    pub(crate) fn new(path: impl Into<PathBuf>, checked: FileId) -> CheckedFile {
        CheckedFile {
            path: path.into(),
            checked: Some(checked),
        }
    }

    /// `path` with no check: for files a caller names itself (tests, model tests), never for the models folder.
    /// Test and test-mode builds only.
    #[cfg(any(test, feature = "test-mode"))]
    pub fn unchecked(path: impl Into<PathBuf>) -> CheckedFile {
        CheckedFile {
            path: path.into(),
            checked: None,
        }
    }

    /// What a transcriber calls just before it loads the file: [`CheckedFile::unchanged`], and a
    /// [`TranscribeError::Load`] for a GGUF file, whatever its name, so one never reaches the engine
    /// (switch-to-transcribe-cpp design 5: a GGUF hparam validation gap found in our audit; upstream report
    /// pending).
    pub fn before_load(&self) -> Result<Option<FileId>, TranscribeError> {
        let id = self.unchanged()?;
        if is_gguf(&self.path) {
            return Err(TranscribeError::Load {
                model: self.path.clone(),
                message: "the file is a GGUF model, which Earful does not load; reinstall the model with \
                          `earful models install`"
                    .into(),
            });
        }
        Ok(id)
    }

    /// The file's identity now, when it is still the one checked; a [`TranscribeError::Load`] when it changed
    /// (or is gone) since.
    pub fn unchanged(&self) -> Result<Option<FileId>, TranscribeError> {
        let now = file_id(&self.path);
        match self.checked {
            Some(checked) if now != Some(checked) => Err(TranscribeError::Load {
                model: self.path.clone(),
                message: "the file changed since it was checked; reinstall the model with `earful models install`"
                    .into(),
            }),
            _ => Ok(now),
        }
    }
}

/// One transcription job: a whole recording in this change (one segment per recording, design 13).
#[derive(Debug, Clone)]
pub struct Request {
    /// The model file to use, as checked. The transcriber loads it if another or none is loaded.
    pub model: CheckedFile,
    /// 16 kHz mono samples in [-1, 1].
    pub audio: Vec<f32>,
    /// The spoken language.
    pub language: Language,
    /// Terms to bias recognition toward (the config's `vocabulary`).
    pub vocabulary: Vec<String>,
    /// The voice activity model to use.
    pub vad: Vad,
    /// Cancels this request (the session was cancelled, or the service is stopping).
    pub cancel: CancelToken,
}

/// Which voice activity model a request uses (design 18).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Vad {
    /// The transcriber's own: the one it was made with, or the catalogue's file next to the Whisper model. Not
    /// checked, so test and test-mode builds only (the model tests name their files).
    #[cfg(any(test, feature = "test-mode"))]
    Own,
    /// This file: `Models::vad_path()`, the catalogue's companion in the models folder, as checked.
    File(CheckedFile),
    /// None: the energy gate alone decides before Whisper. Only for a catalogue without a VAD entry (the test
    /// catalogues); Earful's own catalogue always has one, and a missing file there is a load error instead.
    Off,
}

/// What a recording held.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Transcript {
    /// Recognised text, trimmed, before the replacement rules.
    Text(String),
    /// No speech: the outcome is `no_speech` and nothing is delivered.
    NoSpeech,
}

/// Why transcription failed. Both map to outcome `error_model`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranscribeError {
    /// The model file could not be loaded (missing, corrupt, out of memory).
    Load {
        /// The model file.
        model: PathBuf,
        /// What went wrong.
        message: String,
    },
    /// Inference failed or the worker stopped.
    Inference(String),
    /// The request was cancelled through its [`CancelToken`]; there is no result.
    Cancelled,
}

impl std::fmt::Display for TranscribeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Load { model, message } => {
                write!(f, "cannot load model {}: {message}", model.display())
            }
            Self::Inference(message) => write!(f, "transcription failed: {message}"),
            Self::Cancelled => f.write_str("transcription cancelled"),
        }
    }
}

impl std::error::Error for TranscribeError {}

/// Turns audio into text. Implementations are shared between sessions and keep their model warm.
pub trait Transcriber: Send + Sync {
    /// Starts loading `model` in the background if it is not loaded yet, and returns at once. Call it when a
    /// recording starts, so a cold load overlaps with speech (design 3). Load errors surface in the next
    /// [`transcribe`](Transcriber::transcribe).
    /// It loads only a file that is still the one checked ([`CheckedFile::unchanged`]), here and in
    /// [`transcribe`](Transcriber::transcribe).
    fn preload(&self, model: &CheckedFile);

    /// Transcribes one recording. Blocks until done: call it from a blocking thread. Requests run one at a time,
    /// in order.
    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// A file named `name` in a folder of its own, holding `bytes`.
    fn file(name: &str, bytes: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("checked-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("model.bin");
        std::fs::write(&path, bytes).unwrap();
        path
    }

    fn checked(path: &Path) -> CheckedFile {
        CheckedFile::new(path, file_id(path).unwrap())
    }

    fn refusal(file: &CheckedFile) -> String {
        match file.open() {
            Err(TranscribeError::Load { model, message }) => {
                assert_eq!(model, file.path);
                message
            }
            Ok(_) => panic!("{} was opened for the engine", file.path.display()),
            Err(err) => panic!("{err:?}"),
        }
    }

    #[test]
    fn only_the_formats_the_catalogue_ships_are_opened() {
        // switch-to-transcribe-cpp design 5: an allowlist, so GGUF and any format nobody has listed never reach
        // the engine's loaders.
        let ggml = file("ggml", b"lmgg\x00\x00\x00\x00");
        assert!(checked(&ggml).open().is_ok());
        let gguf = file("gguf", b"GGUF\x03\x00\x00\x00");
        assert!(refusal(&checked(&gguf)).contains("GGUF"));
        for (name, bytes) in [
            ("zeros", &[0u8; 64][..]),
            ("elf", b"\x7fELF\x02\x01\x01\x00"),
        ] {
            let path = file(name, bytes);
            assert!(
                refusal(&checked(&path)).contains("not in a model format Earful loads"),
                "{name}"
            );
        }
    }

    #[test]
    fn a_file_too_short_to_be_a_model_is_refused() {
        let path = file("short", b"lm");
        assert!(refusal(&checked(&path)).contains("too short"));
        let empty = file("empty", b"");
        assert!(refusal(&checked(&empty)).contains("too short"));
    }

    #[test]
    fn a_file_the_check_cannot_read_is_refused() {
        // A failed read never lets the file through to the engine's own open.
        let missing = CheckedFile::unchecked("/nonexistent/model.bin");
        assert!(refusal(&missing).contains("does not exist"));
        let dir = std::env::temp_dir().join(format!("checked-dir-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(refusal(&CheckedFile::unchecked(&dir)).contains("cannot read"));
    }

    #[test]
    fn a_file_swapped_before_the_open_is_refused() {
        let path = file("swapped-before", b"lmggAAAA");
        let checked = checked(&path);
        let other = path.with_file_name("other.bin");
        std::fs::write(&other, b"lmggBBBB").unwrap();
        std::fs::rename(&other, &path).unwrap();
        assert!(refusal(&checked).contains("changed since it was checked"));
    }

    #[test]
    fn the_engine_reads_the_checked_file_when_it_is_swapped_after_the_check() {
        // The identity and format checks and the engine read one open file: a rename over the path between the
        // check and the load does not change what the engine parses.
        let path = file("swapped-after", b"lmggAAAA");
        let opened = checked(&path).open().unwrap();
        let other = path.with_file_name("other.bin");
        std::fs::write(&other, b"lmggBBBB").unwrap();
        std::fs::rename(&other, &path).unwrap();
        let mut read = Vec::new();
        std::fs::File::open(opened.engine_path())
            .unwrap()
            .read_to_end(&mut read)
            .unwrap();
        assert_eq!(read, b"lmggAAAA");
        assert!(
            opened.unchanged(),
            "a rename over the path does not change the open file"
        );
    }

    #[test]
    fn a_file_rewritten_in_place_after_the_open_is_noticed() {
        let path = file("rewritten", b"lmggAAAA");
        let opened = checked(&path).open().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&path, b"lmggBBBB").unwrap();
        assert!(!opened.unchanged());
    }
}
