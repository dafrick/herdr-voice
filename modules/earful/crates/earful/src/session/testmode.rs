//! Test mode's engine (ADR 0018, task 9.0): the script's audio and transcription results instead of the
//! microphone and Whisper, and its clipboard; every other part of the service is unchanged. Only in builds with
//! the `test-mode` feature.

use std::fs::OpenOptions;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::Arc;

use super::{Deps, ModelFiles};
use crate::sink::{Clipboard, ClipboardError, Sinks, SystemClipboard};
use crate::transcribe::{Script, ScriptClipboard};

/// A clipboard that replaces a file's content at each copy (0600), so tests and journeys can read it.
#[derive(Debug)]
pub struct FileClipboard {
    path: PathBuf,
}

impl Clipboard for FileClipboard {
    fn set_text(&self, text: &str) -> Result<(), ClipboardError> {
        let write = || -> std::io::Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&self.path)?;
            file.write_all(text.as_bytes())
        };
        write().map_err(|e| ClipboardError::Unavailable(format!("{}: {e}", self.path.display())))
    }
}

/// A desktop that gives Earful no clipboard.
#[derive(Debug, Default)]
pub struct NoClipboard;

impl Clipboard for NoClipboard {
    fn set_text(&self, _text: &str) -> Result<(), ClipboardError> {
        Err(ClipboardError::Unavailable(
            "the test script has no clipboard".into(),
        ))
    }
}

/// The engine's parts for `script`, keeping `last.json` in `runtime_dir`. The model is never loaded: without the
/// script's own catalogue any model counts as installed; with one, the models folder decides, as without a script.
pub fn scripted(script: &Script, runtime_dir: Option<PathBuf>) -> Result<Deps, String> {
    let clipboard: Arc<dyn Clipboard> = match &script.clipboard {
        ScriptClipboard::System => Arc::new(SystemClipboard::default()),
        ScriptClipboard::File { path } => Arc::new(FileClipboard { path: path.clone() }),
        ScriptClipboard::Unavailable => Arc::new(NoClipboard),
    };
    Ok(Deps {
        audio: Arc::from(script.audio_source()?),
        transcriber: Arc::new(script.transcriber()),
        sinks: Arc::new(Sinks::new(Arc::clone(&clipboard))),
        clipboard,
        model: if script.models.is_some() {
            None
        } else {
            Some(Arc::new(|config| {
                Some(ModelFiles::whisper(format!("scripted-{}", config.model)))
            }))
        },
        runtime_dir,
    })
}
