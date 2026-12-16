//! The system clipboard: the `clipboard` sink and ADR 0012's fallback.
//!
//! [`SystemClipboard`] tries `arboard` first (Wayland data-control, else X11). The clipboard on Linux is served
//! by the program that set it, so one `arboard` instance lives as long as the service and keeps serving what it
//! set; the service is long-lived (ADR 0007), and what it copied is gone when it exits unless a clipboard
//! manager took it. When `arboard` fails (GNOME's Wayland has no data-control), the command-line tools take over
//! if they are installed: `wl-copy` on Wayland, `xclip` or `xsel` on X11. They serve the text from their own
//! background process. When all of them fail, the clipboard is unavailable and the text is kept.

use std::ffi::OsString;
use std::fmt;
use std::io::{self, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use earful_proto::types::{Delivery, OutcomeCode, Reason, Sink as SinkKind, Target};

use super::{CheckError, DeliverOptions, Sink, delivery, text};

/// How long a clipboard command may take before it counts as failed.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(2);

/// Why the clipboard could not be set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardError {
    /// No way to reach a clipboard worked; says what was tried.
    Unavailable(String),
}

impl fmt::Display for ClipboardError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClipboardError::Unavailable(why) => write!(f, "the clipboard is not available: {why}"),
        }
    }
}

impl std::error::Error for ClipboardError {}

/// Something that can put text on the clipboard.
pub trait Clipboard: Send + Sync {
    /// Replace the clipboard's content with `text`.
    fn set_text(&self, text: &str) -> Result<(), ClipboardError>;
}

/// The desktop's clipboard: `arboard`, then the command-line tools.
pub struct SystemClipboard {
    /// Created on first use and kept, so it keeps serving what it set; dropped after an error, so the next copy
    /// tries a fresh one (the desktop may have come up since).
    arboard: Mutex<Option<arboard::Clipboard>>,
    commands: CommandClipboard,
}

impl Default for SystemClipboard {
    fn default() -> Self {
        SystemClipboard {
            arboard: Mutex::new(None),
            commands: CommandClipboard::for_session(),
        }
    }
}

impl SystemClipboard {
    fn set_with_arboard(&self, text: &str) -> Result<(), String> {
        let mut slot = self.arboard.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(arboard::Clipboard::new().map_err(|e| e.to_string())?);
        }
        let result = slot
            .as_mut()
            .map(|c| set_private(c, text).map_err(|e| e.to_string()));
        match result {
            Some(Ok(())) => Ok(()),
            Some(Err(e)) => {
                *slot = None;
                Err(e)
            }
            None => Err("no clipboard".into()),
        }
    }
}

/// Set `text`, marked for clipboard managers to leave out of their history (`x-kde-passwordManagerHint`, the
/// common Linux convention), as dictated text may hold anything (ADR 0013).
#[cfg(target_os = "linux")]
fn set_private(clipboard: &mut arboard::Clipboard, text: &str) -> Result<(), arboard::Error> {
    use arboard::SetExtLinux;
    clipboard.set().exclude_from_history().text(text.to_owned())
}

/// Set `text`; only Linux has a history hint arboard can set.
#[cfg(not(target_os = "linux"))]
fn set_private(clipboard: &mut arboard::Clipboard, text: &str) -> Result<(), arboard::Error> {
    clipboard.set_text(text.to_owned())
}

impl Clipboard for SystemClipboard {
    fn set_text(&self, text: &str) -> Result<(), ClipboardError> {
        let arboard = match self.set_with_arboard(text) {
            Ok(()) => return Ok(()),
            Err(e) => e,
        };
        self.commands
            .set_text(text)
            .map_err(|ClipboardError::Unavailable(commands)| {
                ClipboardError::Unavailable(format!("arboard: {arboard}; {commands}"))
            })
    }
}

/// Copies through command-line tools that read the text on stdin, trying each in turn.
#[derive(Debug, Clone, Default)]
pub struct CommandClipboard {
    commands: Vec<Vec<OsString>>,
}

impl CommandClipboard {
    /// The tools for this session: `wl-copy` when `WAYLAND_DISPLAY` is set, then `xclip` and `xsel` when
    /// `DISPLAY` is set.
    pub fn for_session() -> CommandClipboard {
        let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
        let x11 = std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty());
        let mut commands: Vec<&[&str]> = Vec::new();
        if wayland {
            commands.push(&["wl-copy", "--type", "text/plain;charset=utf-8"]);
        }
        if x11 {
            commands.push(&["xclip", "-selection", "clipboard", "-in"]);
            commands.push(&["xsel", "--clipboard", "--input"]);
        }
        CommandClipboard::new(
            commands
                .into_iter()
                .map(|c| c.iter().map(OsString::from).collect())
                .collect(),
        )
    }

    /// These commands, each a program and its arguments.
    pub fn new(commands: Vec<Vec<OsString>>) -> CommandClipboard {
        CommandClipboard { commands }
    }

    fn run(command: &[OsString], text: &str) -> io::Result<()> {
        let (program, args) = command
            .split_first()
            .ok_or_else(|| io::Error::other("empty command"))?;
        // Output goes nowhere, so a tool that stays behind to serve the clipboard holds no pipe of ours.
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        // Written from a thread, so a tool that never reads cannot block us past the timeout.
        let (written_tx, written) = std::sync::mpsc::channel();
        if let Some(mut stdin) = child.stdin.take() {
            let text = text.to_owned();
            std::thread::spawn(move || written_tx.send(stdin.write_all(text.as_bytes())));
        }
        let deadline = Instant::now() + COMMAND_TIMEOUT;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::new(io::ErrorKind::TimedOut, "timed out"));
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        // A tool that exited without taking the whole text (or left it to a process that never reads) failed.
        written
            .recv_timeout(Duration::from_millis(500))
            .map_err(|_| io::Error::other("did not read the text"))??;
        if status.success() {
            Ok(())
        } else {
            Err(io::Error::other(format!("exited with {status}")))
        }
    }
}

impl Clipboard for CommandClipboard {
    fn set_text(&self, text: &str) -> Result<(), ClipboardError> {
        if self.commands.is_empty() {
            return Err(ClipboardError::Unavailable(
                "no display, so no clipboard tool to try".into(),
            ));
        }
        let mut tried = Vec::new();
        for command in &self.commands {
            match CommandClipboard::run(command, text) {
                Ok(()) => return Ok(()),
                Err(e) => tried.push(format!("{}: {e}", command[0].to_string_lossy())),
            }
        }
        Err(ClipboardError::Unavailable(tried.join("; ")))
    }
}

/// The `clipboard` sink: `copied`, or `kept` with `clipboard_unavailable`.
pub struct ClipboardSink {
    clipboard: Arc<dyn Clipboard>,
}

impl ClipboardSink {
    /// A sink copying to `clipboard`.
    pub fn new(clipboard: Arc<dyn Clipboard>) -> ClipboardSink {
        ClipboardSink { clipboard }
    }
}

impl Sink for ClipboardSink {
    fn kind(&self) -> SinkKind {
        SinkKind::Clipboard
    }

    /// The clipboard cannot be checked without replacing it, so a dictation always starts; a clipboard that
    /// fails at the end keeps the text.
    fn check(&self, _target: Option<&Target>) -> Result<(), CheckError> {
        Ok(())
    }

    fn deliver(&self, text: &str, _opts: &DeliverOptions<'_>) -> Delivery {
        match self.clipboard.set_text(&text::sanitize(text)) {
            Ok(()) => delivery(OutcomeCode::Copied),
            Err(_) => Delivery {
                code: OutcomeCode::Kept,
                reason: Some(Reason::ClipboardUnavailable),
                notes: Vec::new(),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sink::FakeClipboard;
    use std::path::{Path, PathBuf};

    #[test]
    fn clipboard_sink_copies() {
        let clipboard = Arc::new(FakeClipboard::default());
        let sink = ClipboardSink::new(clipboard.clone());
        assert_eq!(sink.check(None), Ok(()));
        assert_eq!(
            sink.deliver("two\nlines", &DeliverOptions::default()),
            delivery(OutcomeCode::Copied)
        );
        assert_eq!(clipboard.copied(), vec!["two\nlines"]);
    }

    #[test]
    fn clipboard_sink_keeps_the_text_without_a_clipboard() {
        let sink = ClipboardSink::new(Arc::new(FakeClipboard::broken()));
        let d = sink.deliver("text", &DeliverOptions::default());
        assert_eq!(
            d,
            Delivery {
                code: OutcomeCode::Kept,
                reason: Some(Reason::ClipboardUnavailable),
                notes: vec![]
            }
        );
    }

    /// A scratch folder for fake clipboard tools.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir = std::env::temp_dir().join(format!("snk-clip-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Scratch(dir)
        }

        /// A tool run by `sh -c` (not a script file: writing an executable while other tests fork can fail with
        /// "text file busy").
        fn tool(&self, name: &str, body: &str) -> Vec<OsString> {
            ["/bin/sh", "-c", body, name].map(OsString::from).to_vec()
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn read(path: &Path) -> String {
        std::fs::read_to_string(path).unwrap_or_default()
    }

    #[test]
    fn commands_are_tried_in_turn_until_one_works() {
        let s = Scratch::new("turn");
        let out = s.path("copied");
        let broken = s.tool("broken", "cat > /dev/null; exit 1");
        let works = s.tool("works", &format!("cat > '{}'", out.display()));
        let missing = vec![s.path("missing").into_os_string()];
        let clipboard = CommandClipboard::new(vec![missing, broken, works]);
        assert_eq!(clipboard.set_text("dictated\ntext"), Ok(()));
        assert_eq!(read(&out), "dictated\ntext");
    }

    #[test]
    fn commands_get_their_arguments() {
        let s = Scratch::new("args");
        let out = s.path("args");
        let mut tool = s.tool(
            "tool",
            &format!("cat > /dev/null; echo \"$@\" > '{}'", out.display()),
        );
        tool.extend(["-selection".into(), "clipboard".into()]);
        let clipboard = CommandClipboard::new(vec![tool]);
        assert_eq!(clipboard.set_text("x"), Ok(()));
        assert_eq!(read(&out), "-selection clipboard\n");
    }

    #[test]
    fn every_command_failing_is_unavailable() {
        let s = Scratch::new("fail");
        let broken = s.tool("broken", "exit 3");
        let clipboard = CommandClipboard::new(vec![broken]);
        let Err(ClipboardError::Unavailable(why)) = clipboard.set_text("x") else {
            panic!("should fail")
        };
        assert!(why.contains("/bin/sh"), "names what it tried: {why}");
        assert!(
            CommandClipboard::new(vec![]).set_text("x").is_err(),
            "no tools, no clipboard"
        );
    }

    #[test]
    fn a_hanging_command_times_out() {
        let s = Scratch::new("hang");
        let hang = s.tool("hang", "cat > /dev/null; exec sleep 30");
        let started = Instant::now();
        assert!(CommandClipboard::new(vec![hang]).set_text("x").is_err());
        assert!(started.elapsed() < COMMAND_TIMEOUT + Duration::from_secs(2));
    }

    #[test]
    fn a_tool_that_stays_behind_does_not_hold_up_the_copy() {
        // Like xclip and wl-copy: the tool forks a server that keeps running and exits.
        let s = Scratch::new("fork");
        let out = s.path("served");
        let tool = s.tool(
            "tool",
            &format!("cat > '{}'; (sleep 30 &) ; exit 0", out.display()),
        );
        let started = Instant::now();
        assert_eq!(CommandClipboard::new(vec![tool]).set_text("x"), Ok(()));
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
