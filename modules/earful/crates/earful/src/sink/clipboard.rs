//! The system clipboard: the `clipboard` sink and ADR 0012's fallback.
//!
//! [`SystemClipboard`] tries `arboard` first (Wayland data-control, else X11). The clipboard on Linux is served
//! by the program that set it, so one `arboard` instance lives as long as the service and keeps serving what it
//! set; the service is long-lived (ADR 0007), and what it copied is gone when it exits unless a clipboard
//! manager took it. When `arboard` fails on Wayland (GNOME's Wayland has no data-control), `wl-copy` takes over if
//! it is installed, with `--sensitive` (the history hint) where it knows it. On X11 there is no fallback:
//! arboard's X11 backend is pure Rust and needs only the display, so `xclip` and `xsel` would add no reach, only a
//! copy without the hint that outlives Earful. Only a local X display is used, so text never crosses the network
//! (ADR 0013). When all of them fail, the clipboard is unavailable and the text is kept.

use std::ffi::OsString;
use std::fmt;
use std::io::{self, Write};
use std::process::Child;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use earful_proto::types::{Delivery, OutcomeCode, Reason, Sink as SinkKind, Target};

use super::{CheckError, DeliverOptions, Sink, delivery, text};

/// How long a clipboard command may take before it counts as failed.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a tool that serves the text must keep running after reading it to count as serving.
const SERVING_SETTLE: Duration = Duration::from_millis(200);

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

    /// How long text set from now on stays before it is cleared, if this clipboard still holds it; `None` keeps
    /// it (`Config.clipboard_clear_s`). Clipboards that cannot clear ignore it.
    fn set_clear_after(&self, _after: Option<Duration>) {}

    /// The service is exiting: stop serving text that was waiting for its clear, so it does not outlive the
    /// service. Text copied without a clear stays.
    fn release(&self) {}
}

/// The clear delay of `Config.clipboard_clear_s`.
pub fn clear_after(clipboard_clear_s: u32) -> Option<Duration> {
    (clipboard_clear_s > 0).then(|| Duration::from_secs(clipboard_clear_s.into()))
}

/// When text Earful copied expires: each copy gets a new generation, and a clear only goes ahead if no newer
/// copy has been made since its own.
#[derive(Debug, Default)]
struct Expiry {
    generation: AtomicU64,
}

impl Expiry {
    /// The generation of a new copy.
    fn next(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Whether `generation` is still the newest copy.
    fn current(&self, generation: u64) -> bool {
        self.generation.load(Ordering::SeqCst) == generation
    }
}

/// Runs `clear` after `after`, unless a newer copy was made by then.
fn clear_later(expiry: &Arc<Expiry>, after: Duration, clear: impl FnOnce() + Send + 'static) {
    let generation = expiry.next();
    let expiry = Arc::clone(expiry);
    let _ = std::thread::Builder::new()
        .name("earful-clipboard-clear".into())
        .spawn(move || {
            std::thread::sleep(after);
            if expiry.current(generation) {
                clear();
            }
        });
}

/// The desktop's clipboard: `arboard`, then the command-line tools.
pub struct SystemClipboard {
    /// Created on first use and kept, so it keeps serving what it set; dropped after an error, so the next copy
    /// tries a fresh one (the desktop may have come up since).
    arboard: Arc<Mutex<Option<arboard::Clipboard>>>,
    /// The clear delay ([`Clipboard::set_clear_after`]) and the copies it applies to.
    clear_after: Mutex<Option<Duration>>,
    expiry: Arc<Expiry>,
    /// The `wl-copy --foreground` processes serving text that is to be cleared, by generation. They end with the
    /// service (see `Drop`), so the text does not outlive a clear that was asked for.
    served: Arc<Mutex<Vec<(u64, Child)>>>,
    /// Why arboard may not be used at all: a `DISPLAY` that is not on this machine, which arboard would reach
    /// over plain TCP (it falls back to X11 also when Wayland is there but has no data-control).
    arboard_refused: Option<String>,
    commands: CommandClipboard,
}

impl Default for SystemClipboard {
    fn default() -> Self {
        let display = std::env::var("DISPLAY").ok().filter(|d| !d.is_empty());
        SystemClipboard {
            arboard: Arc::new(Mutex::new(None)),
            clear_after: Mutex::new(clear_after(crate::config::defaults().clipboard_clear_s)),
            expiry: Arc::default(),
            served: Arc::default(),
            arboard_refused: display.filter(|d| !local_display(d)).map(|d| {
                format!(
                    "DISPLAY={d} is on another host; Earful uses only a display on this machine"
                )
            }),
            commands: CommandClipboard::for_session(),
        }
    }
}

/// Whether an X11 `DISPLAY` names a display on this machine: `:N`, `unix:N`, `unix/:N` or an absolute socket path
/// (`/tmp/launch-x/org.xquartz:0`), or a loopback host, `localhost`, `127.0.0.1` or `::1` (also `[::1]`, and
/// with a `tcp/` prefix), each with an optional `.S` screen. Loopback stays because `ssh -X` sets `localhost:N`,
/// which reaches the person's own display through the SSH tunnel. Any other host would get the text in cleartext.
pub fn local_display(display: &str) -> bool {
    if display.starts_with('/') {
        return true;
    }
    let Some((host, number)) = display.rsplit_once(':') else {
        return false;
    };
    let number_ok = {
        let (n, screen) = number.split_once('.').unwrap_or((number, "0"));
        !n.is_empty()
            && n.bytes().all(|b| b.is_ascii_digit())
            && !screen.is_empty()
            && screen.bytes().all(|b| b.is_ascii_digit())
    };
    let host = host.strip_prefix("tcp/").unwrap_or(host);
    number_ok
        && matches!(
            host,
            "" | "unix" | "unix/" | "localhost" | "127.0.0.1" | "::1" | "[::1]"
        )
}

impl SystemClipboard {
    fn set_with_arboard(&self, text: &str) -> Result<(), String> {
        if let Some(why) = &self.arboard_refused {
            return Err(why.clone());
        }
        let mut slot = self.arboard.lock().unwrap_or_else(|e| e.into_inner());
        let first = SystemClipboard::try_arboard(&mut slot, text);
        let Err(first) = first else { return Ok(()) };
        // One reconnect per copy: the X connection may have been lost, or another client stopped arboard's
        // serving thread (text-out A1).
        reset_arboard(slot.take());
        SystemClipboard::try_arboard(&mut slot, text).map_err(|again| {
            reset_arboard(slot.take());
            let why = if again == first {
                again
            } else {
                format!("{first}; after reconnecting: {again}")
            };
            format!(
                "{why} (stopping the service with `earful service stop` restores the clipboard)"
            )
        })
    }

    fn try_arboard(slot: &mut Option<arboard::Clipboard>, text: &str) -> Result<(), String> {
        if slot.is_none() {
            *slot = Some(arboard::Clipboard::new().map_err(|e| e.to_string())?);
        }
        match slot.as_mut() {
            Some(c) => set_private(c, text).map_err(|e| e.to_string()),
            None => Err("no clipboard".into()),
        }
    }
}

/// Drops `clipboard` so that the next `arboard::Clipboard::new()` connects afresh. arboard 3.7 keeps one global X11
/// instance and tears it down only when a dropped handle sees exactly three owners (the global, its serving thread
/// and that handle). Once the serving thread has exited, the last handle sees two, so the dead instance would be
/// handed out for ever. Dropping a second handle while this one is held gives it the three; when the thread is still
/// alive the extra handle is the fourth owner and dropping `clipboard` after it does the usual teardown.
fn reset_arboard(clipboard: Option<arboard::Clipboard>) {
    let Some(clipboard) = clipboard else { return };
    if let Ok(extra) = arboard::Clipboard::new() {
        drop(extra);
    }
    drop(clipboard);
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

impl Drop for SystemClipboard {
    fn drop(&mut self) {
        self.release();
    }
}

impl Clipboard for SystemClipboard {
    fn release(&self) {
        self.expiry.next();
        let mut served = self.served.lock().unwrap_or_else(|e| e.into_inner());
        for (_, child) in served.iter_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
        served.clear();
    }

    fn set_text(&self, text: &str) -> Result<(), ClipboardError> {
        let after = *self.clear_after.lock().unwrap_or_else(|e| e.into_inner());
        let arboard = match self.set_with_arboard(text) {
            Ok(()) => {
                // Dropping the instance clears the X11 selection only while Earful still owns it, because the
                // history hint is set (arboard's X11 `Drop`), so it never wipes what the person copied since.
                // On Wayland the instance holds nothing and the text stays until replaced: arboard and
                // wl-clipboard-rs offer no way to stop serving it (harden-dependency-use design 10).
                if let Some(after) = after {
                    let slot = Arc::clone(&self.arboard);
                    clear_later(&self.expiry, after, move || {
                        drop(slot.lock().unwrap_or_else(|e| e.into_inner()).take());
                    });
                } else {
                    self.expiry.next();
                }
                return Ok(());
            }
            Err(e) => e,
        };
        let served = self
            .commands
            .set_text_served(text, after.is_some())
            .map_err(|ClipboardError::Unavailable(commands)| {
                ClipboardError::Unavailable(format!("arboard: {arboard}; {commands}"))
            })?;
        match (served, after) {
            // `wl-copy --foreground` serves the text until it is killed; the compositor drops its offer then,
            // only if it is still the selection. One replaced since has already exited.
            (Some(child), Some(after)) => {
                let mut served = self.served.lock().unwrap_or_else(|e| e.into_inner());
                // Those replaced since have exited by themselves; forget them.
                served.retain_mut(|(_, c)| matches!(c.try_wait(), Ok(None)));
                let list = Arc::clone(&self.served);
                // The list's lock is held until the child is in it, so the clear cannot miss it.
                let generation = self.expiry.next();
                served.push((generation, child));
                drop(served);
                let expiry = Arc::clone(&self.expiry);
                let _ = std::thread::Builder::new()
                    .name("earful-clipboard-clear".into())
                    .spawn(move || {
                        std::thread::sleep(after);
                        if !expiry.current(generation) {
                            return;
                        }
                        let mut served = list.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(i) = served.iter().position(|(g, _)| *g == generation) {
                            let (_, mut child) = served.swap_remove(i);
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    });
            }
            (Some(mut child), None) => {
                let _ = child.kill();
                let _ = child.wait();
            }
            (None, _) => {
                self.expiry.next();
            }
        }
        Ok(())
    }

    fn set_clear_after(&self, after: Option<Duration>) {
        *self.clear_after.lock().unwrap_or_else(|e| e.into_inner()) = after;
    }
}

/// Copies through command-line tools that read the text on stdin, trying each in turn.
#[derive(Debug, Clone, Default)]
pub struct CommandClipboard {
    commands: Vec<Vec<OsString>>,
    /// The same tools, staying in the foreground to serve the text (for a timed clear); empty when they have no
    /// such mode.
    foreground: Vec<Vec<OsString>>,
}

impl CommandClipboard {
    /// The tools for this session: `wl-copy` when `WAYLAND_DISPLAY` is set, first with `--sensitive` (the history
    /// hint, wl-clipboard 2.3 and later), then without it for an older `wl-copy` that refuses the flag. Nothing on
    /// X11 (see the module's notes).
    pub fn for_session() -> CommandClipboard {
        CommandClipboard::for_wayland(
            std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty()),
        )
    }

    /// The tools [`for_session`](Self::for_session) picks, by whether the session has Wayland.
    pub fn for_wayland(wayland: bool) -> CommandClipboard {
        let mut commands: Vec<&[&str]> = Vec::new();
        if wayland {
            commands.push(&[
                "wl-copy",
                "--sensitive",
                "--type",
                "text/plain;charset=utf-8",
            ]);
            commands.push(&["wl-copy", "--type", "text/plain;charset=utf-8"]);
        }
        let mut clipboard = CommandClipboard::new(
            commands
                .into_iter()
                .map(|c| c.iter().map(OsString::from).collect())
                .collect(),
        );
        // `--foreground` keeps wl-copy serving as Earful's child, so it can be stopped when the text expires.
        clipboard.foreground = clipboard
            .commands
            .iter()
            .map(|c| {
                let mut c = c.clone();
                c.insert(1, "--foreground".into());
                c
            })
            .collect();
        clipboard
    }

    /// These commands, each a program and its arguments.
    pub fn new(commands: Vec<Vec<OsString>>) -> CommandClipboard {
        CommandClipboard {
            commands,
            foreground: Vec::new(),
        }
    }

    /// These commands, plus `foreground`: the same tools serving the text until killed.
    pub fn with_foreground(
        commands: Vec<Vec<OsString>>,
        foreground: Vec<Vec<OsString>>,
    ) -> CommandClipboard {
        CommandClipboard {
            commands,
            foreground,
        }
    }

    /// Sets the text; with `served` and tools that have a foreground mode, through one that stays to serve it,
    /// returned so it can be stopped later. `Ok(None)` when it was set by a tool that serves on its own.
    fn set_text_served(&self, text: &str, served: bool) -> Result<Option<Child>, ClipboardError> {
        if !served || self.foreground.is_empty() {
            return self.set_text(text).map(|()| None);
        }
        let mut tried = Vec::new();
        for command in &self.foreground {
            match CommandClipboard::run_serving(command, text) {
                Ok(child) => return Ok(Some(child)),
                Err(e) => tried.push(format!("{}: {e}", command[0].to_string_lossy())),
            }
        }
        Err(ClipboardError::Unavailable(tried.join("; ")))
    }

    /// Runs a tool that reads the text and then keeps serving it. It has succeeded once it has read all of it
    /// and is still running a moment later; one that exits by then failed (an older `wl-copy` refusing
    /// `--sensitive` exits at once), or was replaced already.
    fn run_serving(command: &[OsString], text: &str) -> io::Result<Child> {
        let (program, args) = command
            .split_first()
            .ok_or_else(|| io::Error::other("empty command"))?;
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let (written_tx, written) = std::sync::mpsc::channel();
        if let Some(mut stdin) = child.stdin.take() {
            let text = text.to_owned();
            std::thread::spawn(move || written_tx.send(stdin.write_all(text.as_bytes())));
        }
        let wrote = written.recv_timeout(COMMAND_TIMEOUT);
        std::thread::sleep(SERVING_SETTLE);
        match child.try_wait()? {
            Some(status) => {
                let _ = child.wait();
                Err(io::Error::other(format!("exited with {status}")))
            }
            None => match wrote {
                Ok(Ok(())) => Ok(child),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    Err(io::Error::other("did not read the text"))
                }
            },
        }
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
            Err(e) => Delivery {
                code: OutcomeCode::Kept,
                reason: Some(Reason::ClipboardUnavailable),
                notes: Vec::new(),
                detail: Some(e.to_string()),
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
                notes: vec![],
                detail: Some("the clipboard is not available: no clipboard in this test".into()),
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
    fn only_wl_copy_with_the_history_hint_first_and_never_xclip_or_xsel() {
        let tools = |c: CommandClipboard| -> Vec<String> {
            c.commands
                .iter()
                .map(|c| {
                    c.iter()
                        .map(|a| a.to_string_lossy().into_owned())
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .collect()
        };
        assert_eq!(
            tools(CommandClipboard::for_wayland(true)),
            [
                "wl-copy --sensitive --type text/plain;charset=utf-8",
                "wl-copy --type text/plain;charset=utf-8"
            ]
        );
        assert!(tools(CommandClipboard::for_wayland(false)).is_empty());
    }

    #[test]
    fn only_local_displays_are_used() {
        for local in [
            ":0",
            ":1.0",
            "unix:0",
            "unix/:0",
            "/tmp/launch-a/org.xquartz:0",
            "localhost:10.0",
            "localhost:10",
            "127.0.0.1:0",
            "::1:0",
            "[::1]:0",
            "tcp/localhost:10.0",
        ] {
            assert!(local_display(local), "{local}");
        }
        for remote in [
            "otherhost:0",
            "10.0.0.2:0",
            "tcp/host:0",
            "host/unix:0",
            "localhost.evil.example:0",
            ":",
            "localhost:",
            ":0.",
            ":x",
            "",
        ] {
            assert!(!local_display(remote), "{remote}");
        }
        let refused = without_arboard(CommandClipboard::default());
        let Err(ClipboardError::Unavailable(why)) = refused.set_text("x") else {
            panic!("a remote display was used")
        };
        assert!(why.contains("is on another host"), "{why}");
    }

    /// The system clipboard with arboard refused (as for a remote display), so only `commands` are tried.
    fn without_arboard(commands: CommandClipboard) -> SystemClipboard {
        SystemClipboard {
            arboard: Arc::new(Mutex::new(None)),
            clear_after: Mutex::new(None),
            expiry: Arc::default(),
            served: Arc::default(),
            arboard_refused: Some(
                "DISPLAY=otherhost:0 is on another host; Earful uses only a display on this machine".into(),
            ),
            commands,
        }
    }

    fn alive(pid: &str) -> bool {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
            && !read(Path::new(&format!("/proc/{pid}/stat"))).contains(") Z ")
    }

    #[test]
    fn text_served_by_a_tool_is_cleared_after_the_delay() {
        // Like `wl-copy --foreground`: it reads the text, then serves it until it is stopped.
        let s = Scratch::new("expire");
        let (pid, out) = (s.path("pid"), s.path("copied"));
        let serve = |n: &str| {
            s.tool(
                n,
                &format!(
                    "cat > '{}'; echo $$ > '{}'; exec sleep 30",
                    out.display(),
                    pid.display()
                ),
            )
        };
        let clipboard = without_arboard(CommandClipboard::with_foreground(
            vec![],
            vec![serve("first")],
        ));
        clipboard.set_clear_after(Some(Duration::from_millis(600)));
        assert_eq!(clipboard.set_text("secret"), Ok(()));
        assert_eq!(read(&out), "secret");
        let first = read(&pid).trim().to_owned();
        assert!(alive(&first), "the tool does not serve the text");
        std::thread::sleep(Duration::from_millis(1500));
        assert!(!alive(&first), "the text was not cleared after the delay");
    }

    #[test]
    fn text_kept_for_a_clear_ends_with_the_service() {
        // The service stops before the delay is over: the tool serving the text is stopped with it, so the
        // text does not stay on the clipboard for good.
        let s = Scratch::new("drop");
        let (pid, out) = (s.path("pid"), s.path("copied"));
        let serve = s.tool(
            "serve",
            &format!(
                "cat > '{}'; echo $$ > '{}'; exec sleep 30",
                out.display(),
                pid.display()
            ),
        );
        let clipboard = without_arboard(CommandClipboard::with_foreground(vec![], vec![serve]));
        clipboard.set_clear_after(Some(Duration::from_secs(60)));
        assert_eq!(clipboard.set_text("secret"), Ok(()));
        let served = read(&pid).trim().to_owned();
        assert!(alive(&served), "the tool does not serve the text");
        drop(clipboard);
        assert!(!alive(&served), "the text outlived the service");
    }

    #[test]
    fn a_newer_copy_is_not_cleared_by_an_older_ones_delay() {
        let expiry = Arc::new(Expiry::default());
        let cleared = Arc::new(AtomicU64::new(0));
        let count = |c: &Arc<AtomicU64>| {
            let c = Arc::clone(c);
            move || {
                c.fetch_add(1, Ordering::SeqCst);
            }
        };
        clear_later(&expiry, Duration::from_millis(300), count(&cleared));
        std::thread::sleep(Duration::from_millis(100));
        clear_later(&expiry, Duration::from_millis(600), count(&cleared));
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(
            cleared.load(Ordering::SeqCst),
            0,
            "the older delay cleared the newer copy"
        );
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(cleared.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_tool_that_exits_at_once_is_not_serving_and_the_next_is_tried() {
        // An older wl-copy refuses `--sensitive` and exits; the next command, without it, serves.
        let s = Scratch::new("serving");
        let out = s.path("copied");
        let refuses = s.tool("refuses", "cat > /dev/null; exit 1");
        let serves = s.tool(
            "serves",
            &format!("cat > '{}'; exec sleep 30", out.display()),
        );
        let clipboard = without_arboard(CommandClipboard::with_foreground(
            vec![],
            vec![refuses, serves],
        ));
        clipboard.set_clear_after(Some(Duration::from_millis(100)));
        assert_eq!(clipboard.set_text("x"), Ok(()));
        assert_eq!(read(&out), "x");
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
