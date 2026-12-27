//! Test mode's engine (ADR 0021, task 9.0): the script's audio and transcription results instead of the
//! microphone and Whisper, and its clipboard; every other part of the service is unchanged. Only in builds with
//! the `test-mode` feature.

use std::fs::OpenOptions;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use super::{Deps, ModelFiles};
use crate::events::ClientConnection;
use crate::server::Traffic;
use crate::sink::{Clipboard, ClipboardError, Sinks, SystemClipboard};
use crate::transcribe::{Script, ScriptClipboard, script};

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
        audio: Arc::from(script::audio_source(script)?),
        transcriber: Arc::new(script::transcriber(script)),
        sinks: Arc::new(Sinks::new(Arc::clone(&clipboard))),
        clipboard,
        model: if script.models.is_some() {
            None
        } else {
            Some(Arc::new(|config| {
                Ok(ModelFiles::whisper(format!("scripted-{}", config.model)))
            }))
        },
        runtime_dir,
    })
}

/// The file next to a test script where [`ProtocolLog`] writes.
pub const PROTOCOL_LOG: &str = "protocol-log.jsonl";

/// Test mode's log of each connection's protocol traffic (storyboards-as-artifacts design 3): one JSON line per
/// `hello`, per request that reached its handler and per event sent, with the process, the connection and the
/// client name its `hello` gave. Appends, so services started one after another in a journey share one log.
#[derive(Debug)]
pub struct ProtocolLog {
    file: Mutex<std::fs::File>,
}

impl ProtocolLog {
    /// Opens (or creates, 0600) the log at `path` for appending.
    pub fn open(path: &std::path::Path) -> std::io::Result<ProtocolLog> {
        let file = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .open(path)?;
        Ok(ProtocolLog {
            file: Mutex::new(file),
        })
    }

    fn write(&self, connection: &ClientConnection, kind: &str, name: &str) {
        let line = serde_json::json!({
            "pid": std::process::id(),
            "connection": connection.id.0,
            "client": connection.client,
            kind: name,
        });
        let mut file = self.file.lock().unwrap_or_else(|e| e.into_inner());
        // A log that cannot be written fails the journey that reads it, which is where it matters.
        let _ = writeln!(file, "{line}");
    }
}

impl Traffic for ProtocolLog {
    fn request(&self, connection: &ClientConnection, method: &str) {
        self.write(connection, "request", method);
    }

    fn event(&self, connection: &ClientConnection, event: &str) {
        self.write(connection, "event", event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::ConnectionId;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn the_protocol_log_has_one_line_per_call_and_event_naming_the_connection_and_client() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(PROTOCOL_LOG);
        let log = ProtocolLog::open(&path).unwrap();
        let mod_ = ClientConnection {
            id: ConnectionId(7),
            client: "herdr-voice".into(),
        };
        log.request(&mod_, "hello");
        log.event(&mod_, "event.state");
        // A second service in the same journey appends.
        let again = ProtocolLog::open(&path).unwrap();
        again.request(
            &ClientConnection {
                id: ConnectionId(1),
                client: "cli".into(),
            },
            "service.stop",
        );
        let lines: Vec<serde_json::Value> = std::fs::read_to_string(&path)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let pid = std::process::id();
        assert_eq!(
            lines,
            [
                serde_json::json!({"pid": pid, "connection": 7, "client": "herdr-voice", "request": "hello"}),
                serde_json::json!({"pid": pid, "connection": 7, "client": "herdr-voice", "event": "event.state"}),
                serde_json::json!({"pid": pid, "connection": 1, "client": "cli", "request": "service.stop"}),
            ]
        );
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
