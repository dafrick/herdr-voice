//! The `transcribe` stage (ADR 0022, ADR 0015, design 5): 16 kHz mono audio in, text or "no speech" out, behind
//! the [`Transcriber`] trait. The speech engine worker runs it (`earful::worker::WorkerTranscriber`,
//! isolate-speech-engine design 1); in tests and test mode a [`ScriptedTranscriber`] can return scripted results
//! instead.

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
pub use whisper::known_language;
pub(crate) use whisper::threads;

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

/// Cancels a transcription: the worker is told at once and the request returns [`TranscribeError::Cancelled`].
/// Clones share the flag.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    /// A token not yet cancelled.
    pub fn new() -> Self {
        Self::default()
    }

    /// Cancels the request; it can no longer succeed.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    /// Whether [`cancel`](CancelToken::cancel) was called.
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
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

/// The first four bytes of every model format Earful loads (switch-to-transcribe-cpp design 5). Every file the
/// catalogue ships, the Whisper models and the Silero voice activity model, is in ggml's legacy format, which
/// starts with `lmgg` (0x67676d6c, little-endian). Anything else is refused before the engine sees it: GGUF (a GGUF
/// hparam validation gap found in our audit; upstream report pending), and every format nobody has listed here.
pub const MODEL_MAGICS: &[[u8; 4]] = &[*b"lmgg"];

/// A model file opened for the engine by [`CheckedFile::open`]: the identity and format checks read this open
/// file, and the engine worker reads it too, through [`OpenModel::try_clone_fd`], so a file renamed over the path
/// after the check is not what the engine parses.
#[derive(Debug)]
pub struct OpenModel {
    file: std::fs::File,
    id: FileId,
}

impl OpenModel {
    /// Another descriptor of the open file, to send to the speech engine worker with its `load` (isolate-speech-engine
    /// design 7).
    pub fn try_clone_fd(&self) -> std::io::Result<std::os::fd::OwnedFd> {
        self.file.try_clone().map(std::os::fd::OwnedFd::from)
    }

    /// The identity of the open file when it was opened.
    pub fn id(&self) -> FileId {
        self.id
    }

    /// Whether the open file is still as it was opened: false when it was written to since (a rewrite in place
    /// during the load), so what the engine parsed may not be what was checked.
    pub fn unchanged(&self) -> bool {
        self.file
            .metadata()
            .is_ok_and(|m| file_id_of(&m) == self.id)
    }
}

/// A model file as it was checked against its SHA-256 (harden-dependency-use design 3): its path and the identity
/// of the file that was hashed. A transcriber loads it only while the file at `path` still has that identity: it
/// checks just before every load (a first load, a reload, the voice activity model) and again right after it, and
/// refuses a file that changed since, without parsing it. Every backend goes through [`CheckedFile::open`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedFile {
    /// Where it is.
    pub path: PathBuf,
    /// The identity of the file that was checked; `None` only from [`CheckedFile::unchecked`], which release
    /// builds do not have, so nothing there can load a file no check covers.
    checked: Option<FileId>,
    /// Whether the model always loads on the CPU, as its catalogue entry says (add-large-v3-turbo design 4).
    cpu_only: bool,
    /// Whether the person supplied it, rather than Earful's catalogue: such a model loads only in a worker with
    /// Landlock's file rules (isolate-speech-engine design 4, task 4.7). Nothing makes one in release builds yet; the
    /// change that brings the first such model finds the rule in place.
    from_person: bool,
}

impl CheckedFile {
    /// `path`, checked as the file with identity `checked`. Only `Models` makes one in release code, from the
    /// identity it hashed; outside this crate nothing can, so a client of the library cannot claim a check.
    pub(crate) fn new(path: impl Into<PathBuf>, checked: FileId) -> CheckedFile {
        CheckedFile {
            path: path.into(),
            checked: Some(checked),
            cpu_only: false,
            from_person: false,
        }
    }

    /// The same file, to be loaded only on the CPU when `cpu_only` (its catalogue entry's flag).
    pub fn with_cpu_only(mut self, cpu_only: bool) -> CheckedFile {
        self.cpu_only = cpu_only;
        self
    }

    /// Whether the model always loads on the CPU, whatever the `backend` setting.
    pub fn cpu_only(&self) -> bool {
        self.cpu_only
    }

    /// Whether the model is one of Earful's catalogue (not one the person supplied).
    pub fn is_catalogue(&self) -> bool {
        !self.from_person
    }

    /// The same file, as one the person supplied. Test and test-mode builds only, until such models exist.
    #[cfg(any(test, feature = "test-mode"))]
    pub fn from_person(mut self) -> CheckedFile {
        self.from_person = true;
        self
    }

    /// `path` with no check: for files a caller names itself (tests, model tests), never for the models folder.
    /// Test and test-mode builds only.
    #[cfg(any(test, feature = "test-mode"))]
    pub fn unchecked(path: impl Into<PathBuf>) -> CheckedFile {
        CheckedFile {
            path: path.into(),
            checked: None,
            cpu_only: false,
            from_person: false,
        }
    }

    /// Opens the file for the engine, which every backend does just before every load (a first load, a reload,
    /// the voice activity model): the open file must be the one checked, and in a format in [`MODEL_MAGICS`]. A
    /// file that changed since its check, cannot be read, is too short or is in another format is a
    /// [`TranscribeError::Load`], and the engine never sees it.
    pub fn open(&self) -> Result<OpenModel, TranscribeError> {
        use std::io::{ErrorKind, Read};
        let refuse = |message: String| TranscribeError::Load {
            model: self.path.clone(),
            message,
        };
        let mut file = std::fs::File::open(&self.path).map_err(|e| match e.kind() {
            ErrorKind::NotFound => refuse("the file does not exist".into()),
            _ => refuse(format!("cannot read the file: {e}")),
        })?;
        let id = file
            .metadata()
            .map(|m| file_id_of(&m))
            .map_err(|e| refuse(format!("cannot read the file: {e}")))?;
        if self.checked.is_some_and(|checked| checked != id) {
            return Err(refuse(
                "the file changed since it was checked; reinstall the model with `earful models install`".into(),
            ));
        }
        let mut magic = [0u8; 4];
        file.read_exact(&mut magic).map_err(|e| match e.kind() {
            ErrorKind::UnexpectedEof => refuse(
                "the file is too short to be a model; reinstall the model with `earful models install`".into(),
            ),
            _ => refuse(format!("cannot read the file: {e}")),
        })?;
        if !MODEL_MAGICS.contains(&magic) {
            return Err(refuse(if &magic == b"GGUF" {
                "the file is a GGUF model, which Earful does not load; reinstall the model with \
                 `earful models install`"
                    .into()
            } else {
                "the file is not in a model format Earful loads; reinstall the model with \
                 `earful models install`"
                    .into()
            }));
        }
        Ok(OpenModel { file, id })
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

/// Why transcription failed: `error_model`, or `error_internal` for an install that is broken or cannot run here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranscribeError {
    /// The model file could not be loaded (missing, corrupt, out of memory).
    Load {
        /// The model file.
        model: PathBuf,
        /// What went wrong.
        message: String,
    },
    /// The speech engine failed: what the person reads, and the whole chain of why, for the log.
    Engine(Plain, String),
    /// Transcription could not run, in plain words (an unknown language, a scripted failure).
    Inference(String),
    /// The request was cancelled through its [`CancelToken`]; there is no result.
    Cancelled,
    /// Earful's install is broken (isolate-speech-engine design 10a): no worker build, one that cannot start, one
    /// that is not its listed build, or one of another version. Not the model's fault, and setup cannot fix it.
    Install(String),
    /// The listed worker cannot run on this machine: it stopped before `ready` (seccomp or Landlock missing, a CPU
    /// it cannot use). Reinstalling does not help (design 10a, #234 review).
    Unavailable(String),
}

impl std::fmt::Display for TranscribeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Load { model, message } => {
                write!(f, "cannot load model {}: {message}", model.display())
            }
            Self::Engine(_, why) | Self::Inference(why) => write!(f, "transcription failed: {why}"),
            Self::Cancelled => f.write_str("transcription cancelled"),
            Self::Install(why) => write!(f, "Earful's install is broken: {why}; reinstall Earful"),
            Self::Unavailable(why) => {
                write!(f, "Earful's speech engine cannot run on this system: {why}")
            }
        }
    }
}

impl std::error::Error for TranscribeError {}

impl TranscribeError {
    /// The outcome's detail: one plain sentence for the person, without the chain of internals that led to it,
    /// which the log keeps (the error's `Display`). The owner's decision for the release (#243 follow-up).
    pub fn detail(&self) -> String {
        match self {
            Self::Engine(plain, _) => plain.to_string(),
            Self::Load { message, .. } | Self::Inference(message) => message.clone(),
            Self::Cancelled => "transcription cancelled".into(),
            Self::Install(_) => "Earful's install is broken; run Voice: setup to reinstall it".into(),
            Self::Unavailable(_) => {
                "Earful's speech engine cannot run on this system; run Voice: setup to see what it lacks"
                    .into()
            }
        }
    }
}

/// What went wrong with the speech engine, as the person reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plain {
    /// It crashed, or broke the protocol, which is treated the same (design 5, 10).
    Stopped,
    /// A job or a write past its deadline: it hung and was killed.
    TookTooLong,
    TookTooLongToStart,
    TookTooLongToLoad,
    TookTooLongToStop,
    /// It crashed again and again: the backoff holds the next start.
    KeepsStopping,
    CouldNotStart,
    /// The engine itself answered that the job failed.
    CouldNotTranscribe,
    /// A reply over the job's text or segment budget (a model that repeats itself).
    TooMuchText,
    /// A request the protocol does not allow: Earful's own bug.
    Misused,
}

impl std::fmt::Display for Plain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Plain::Stopped => "the speech engine stopped unexpectedly",
            Plain::TookTooLong => "the speech engine took too long and was stopped",
            Plain::TookTooLongToStart => "the speech engine took too long to start and was stopped",
            Plain::TookTooLongToLoad => {
                "the speech engine took too long to load the model and was stopped"
            }
            Plain::TookTooLongToStop => "the speech engine took too long to stop",
            Plain::KeepsStopping => {
                "the speech engine keeps stopping; dictate again in half a minute"
            }
            Plain::CouldNotStart => "the speech engine could not start",
            Plain::CouldNotTranscribe => "the speech engine could not transcribe the recording",
            Plain::TooMuchText => "the speech engine produced too much text and was stopped",
            Plain::Misused => "Earful could not use the speech engine",
        })
    }
}

/// Turns audio into text. Implementations are shared between sessions and keep their model warm.
pub trait Transcriber: Send + Sync {
    /// Starts loading `model` in the background if it is not loaded yet, and returns at once. Call it when a
    /// recording starts, so a cold load overlaps with speech (design 3). Load errors surface in the next
    /// [`transcribe`](Transcriber::transcribe).
    /// It loads only a file that is still the one checked ([`CheckedFile::open`]), here and in
    /// [`transcribe`](Transcriber::transcribe).
    fn preload(&self, model: &CheckedFile);

    /// Transcribes one recording. Blocks until done: call it from a blocking thread. Requests run one at a time,
    /// in order.
    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError>;

    /// What the Whisper model runs on, when the transcriber knows better than the build: the worker's, once its
    /// GPU worker passed the probe or gave way to the CPU one (isolate-speech-engine task 4.3). `hello` reports it.
    fn backend(&self) -> Option<earful_proto::types::Backend> {
        None
    }

    /// Asks to be told when the GPU speech engine crashed and Earful moved to the CPU, so the service saves
    /// `backend = "cpu"` (isolate-speech-engine design 9). Not called when `EARFUL_VARIANT` chose the build.
    fn on_gpu_fallback(&self, _hook: FallbackHook) {}

    /// Whether such a move happened since the last call: the next outcome carries the `gpu_fallback` note.
    fn take_gpu_fallback(&self) -> bool {
        false
    }
}

/// What [`Transcriber::on_gpu_fallback`] calls, on the transcriber's own thread.
pub type FallbackHook = std::sync::Arc<dyn Fn() + Send + Sync>;

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// A model file in a folder of its own, removed with it (#219).
    struct ModelFile {
        path: PathBuf,
        _dir: crate::scratch::Scratch,
    }

    impl std::ops::Deref for ModelFile {
        type Target = Path;
        fn deref(&self) -> &Path {
            &self.path
        }
    }

    impl AsRef<Path> for ModelFile {
        fn as_ref(&self) -> &Path {
            &self.path
        }
    }

    /// A file holding `bytes` in a folder of its own named after `name`.
    fn file(name: &str, bytes: &[u8]) -> ModelFile {
        let dir = crate::scratch::Scratch::new(&format!("checked-{name}"));
        let path = dir.join("model.bin");
        std::fs::write(&path, bytes).unwrap();
        ModelFile { path, _dir: dir }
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
        let dir = crate::scratch::Scratch::new("checked-dir");
        assert!(refusal(&CheckedFile::unchecked(dir.to_path_buf())).contains("cannot read"));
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
        let mut sent = std::fs::File::from(opened.try_clone_fd().unwrap());
        std::io::Seek::rewind(&mut sent).unwrap();
        sent.read_to_end(&mut read).unwrap();
        assert_eq!(read, b"lmggAAAA");
    }

    #[test]
    fn a_file_rewritten_in_place_after_the_open_is_noticed() {
        let path = file("rewritten", b"lmggAAAA");
        let opened = checked(&path).open().unwrap();
        // Another length, so the identity differs without waiting for the clock to move on.
        std::fs::write(&path, b"lmggBBBBBB").unwrap();
        assert!(!opened.unchanged());
    }

    #[test]
    fn a_failure_tells_the_person_one_plain_sentence_and_the_log_the_whole_chain() {
        // The owner's decision for the release (#243 follow-up): the outcome's detail is one plain sentence; what
        // led to it stays in Earful's log, which prints the error itself.
        let crash = TranscribeError::Engine(
            Plain::Stopped,
            "the speech engine stopped: the channel closed".into(),
        );
        assert_eq!(crash.detail(), "the speech engine stopped unexpectedly");
        assert_eq!(
            crash.to_string(),
            "transcription failed: the speech engine stopped: the channel closed"
        );
        for (plain, said) in [
            (Plain::Stopped, "the speech engine stopped unexpectedly"),
            (
                Plain::TookTooLong,
                "the speech engine took too long and was stopped",
            ),
            (
                Plain::TookTooLongToStart,
                "the speech engine took too long to start and was stopped",
            ),
            (
                Plain::TookTooLongToLoad,
                "the speech engine took too long to load the model and was stopped",
            ),
            (
                Plain::TookTooLongToStop,
                "the speech engine took too long to stop",
            ),
            (
                Plain::KeepsStopping,
                "the speech engine keeps stopping; dictate again in half a minute",
            ),
            (Plain::CouldNotStart, "the speech engine could not start"),
            (
                Plain::CouldNotTranscribe,
                "the speech engine could not transcribe the recording",
            ),
            (
                Plain::TooMuchText,
                "the speech engine produced too much text and was stopped",
            ),
            (Plain::Misused, "Earful could not use the speech engine"),
        ] {
            assert_eq!(TranscribeError::Engine(plain, "why".into()).detail(), said);
        }
        let install = TranscribeError::Install("/x/earful-transcribe cannot start (denied)".into());
        assert_eq!(
            install.detail(),
            "Earful's install is broken; run Voice: setup to reinstall it"
        );
        assert!(install.to_string().contains("/x/earful-transcribe"));
        let unavailable =
            TranscribeError::Unavailable("refusing to run: seccomp is missing".into());
        assert_eq!(
            unavailable.detail(),
            "Earful's speech engine cannot run on this system; run Voice: setup to see what it lacks"
        );
        assert!(unavailable.to_string().contains("seccomp"));
        // A load error is already said in plain words; the path is the log's.
        let load = TranscribeError::Load {
            model: PathBuf::from("/m/ggml-base.bin"),
            message: "the model file changed while it was loaded; try again".into(),
        };
        assert_eq!(
            load.detail(),
            "the model file changed while it was loaded; try again"
        );
        assert!(load.to_string().contains("/m/ggml-base.bin"));
        let language = TranscribeError::Inference("unknown language \"xx\"".into());
        assert_eq!(language.detail(), "unknown language \"xx\"");
    }
}
