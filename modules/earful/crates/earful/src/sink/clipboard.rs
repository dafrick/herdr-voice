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
/// How long a tool that serves the text must keep running after reading it to count as serving; one that refuses
/// an option exits well within it, even on a loaded machine.
const SERVING_SETTLE: Duration = Duration::from_millis(300);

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

/// Hands out copy generations: each copy gets a new one, and a clear goes ahead only for the newest copy.
#[derive(Debug, Default)]
struct Generations(AtomicU64);

impl Generations {
    fn next(&self) -> u64 {
        self.0.fetch_add(1, Ordering::SeqCst) + 1
    }
}

/// A value that copies replace and a clear may take, with the generation of the copy that set it. Both happen
/// under one lock, so a clear for an older copy can never take a newer one: a copy in progress holds the lock
/// until its generation is recorded (harden-dependency-use design 10).
struct Owned<T> {
    slot: Mutex<(Option<T>, u64)>,
}

impl<T> Default for Owned<T> {
    fn default() -> Self {
        Owned {
            slot: Mutex::new((None, 0)),
        }
    }
}

impl<T> Owned<T> {
    /// Runs `set` on the value under the lock; on success the value belongs to a new copy, whose generation is
    /// returned.
    fn set<E>(
        &self,
        generations: &Generations,
        set: impl FnOnce(&mut Option<T>) -> Result<(), E>,
    ) -> Result<u64, E> {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        set(&mut slot.0)?;
        slot.1 = generations.next();
        Ok(slot.1)
    }

    /// Takes the value if it still belongs to copy `generation`.
    fn take_if(&self, generation: u64) -> Option<T> {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if slot.1 == generation {
            slot.0.take()
        } else {
            None
        }
    }

    /// Marks the value as belonging to no copy, so no pending clear takes it.
    fn disown(&self, generations: &Generations) {
        self.slot.lock().unwrap_or_else(|e| e.into_inner()).1 = generations.next();
    }
}

/// One thread that runs the newest pending clear at its deadline. A new copy replaces the pending clear: only the
/// newest copy's text can still be on the clipboard, so an older clear has nothing left to do.
#[derive(Default)]
struct Timer {
    state: Mutex<TimerState>,
    wake: std::sync::Condvar,
}

#[derive(Default)]
struct TimerState {
    pending: Option<(Instant, Box<dyn FnOnce() + Send>)>,
    running: bool,
    stopped: bool,
}

impl Timer {
    /// Runs `clear` after `after`, unless another clear is scheduled first or the timer is stopped.
    fn schedule(self: &Arc<Self>, after: Duration, clear: impl FnOnce() + Send + 'static) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.stopped {
            return;
        }
        state.pending = Some((Instant::now() + after, Box::new(clear)));
        if !state.running {
            let timer = Arc::clone(self);
            state.running = std::thread::Builder::new()
                .name("earful-clipboard-clear".into())
                .spawn(move || timer.run())
                .is_ok();
        }
        self.wake.notify_all();
    }

    /// Drops the pending clear.
    fn cancel(&self) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).pending = None;
    }

    /// Drops the pending clear and ends the thread.
    fn stop(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pending = None;
        state.stopped = true;
        self.wake.notify_all();
    }

    fn run(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if state.stopped {
                state.running = false;
                return;
            }
            let wait = state
                .pending
                .as_ref()
                .map(|(deadline, _)| deadline.saturating_duration_since(Instant::now()));
            match wait {
                None => state = self.wake.wait(state).unwrap_or_else(|e| e.into_inner()),
                Some(left) if !left.is_zero() => {
                    state = self
                        .wake
                        .wait_timeout(state, left)
                        .unwrap_or_else(|e| e.into_inner())
                        .0;
                }
                Some(_) => {
                    if let Some((_, clear)) = state.pending.take() {
                        drop(state);
                        clear();
                        state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    }
                }
            }
        }
    }
}

/// The `wl-copy --foreground` processes serving text that is to be cleared, by copy generation, also listed in the
/// runtime folder so a service that crashed can stop them when it starts again.
#[derive(Default)]
struct Served {
    children: Vec<(u64, Child)>,
    /// The service is exiting: a child that comes in now is stopped at once.
    released: bool,
    /// Where their process ids are kept (`clipboard-served` in the runtime folder), if anywhere.
    record: Option<std::path::PathBuf>,
    /// Whether this service wrote the record: one that never served (a second instance that lost the race for the
    /// lock) leaves the running service's record alone.
    recorded: bool,
}

/// The file in the runtime folder that lists the `wl-copy` processes serving text that is to be cleared.
pub const SERVED_FILE: &str = "clipboard-served";

impl Served {
    /// Adds the child serving copy `generation`; stops it at once if the service is exiting.
    fn add(&mut self, generation: u64, mut child: Child) {
        // Those replaced since have exited by themselves; forget them.
        self.children
            .retain_mut(|(_, c)| matches!(c.try_wait(), Ok(None)));
        if self.released {
            let _ = child.kill();
            let _ = child.wait();
        } else {
            self.children.push((generation, child));
        }
        self.write();
    }

    /// Stops the child serving copy `generation`, if it still serves.
    fn stop(&mut self, generation: u64) {
        self.children.retain_mut(|(g, child)| {
            if *g == generation {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
            matches!(child.try_wait(), Ok(None))
        });
        self.write();
    }

    /// Stops every child, and any that come in later.
    fn release(&mut self) {
        self.released = true;
        for (_, child) in &mut self.children {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.children.clear();
        self.write();
    }

    /// Records the children's process ids and start times, or removes the record when there are none.
    fn write(&mut self) {
        let Some(record) = &self.record else { return };
        let lines: Vec<String> = self
            .children
            .iter()
            .filter_map(|(_, c)| process_start(c.id()).map(|start| format!("{} {start}", c.id())))
            .collect();
        if lines.is_empty() {
            if self.recorded {
                let _ = std::fs::remove_file(record);
            }
        } else {
            let _ = std::fs::write(record, lines.join("\n") + "\n");
            self.recorded = true;
        }
    }
}

/// When process `pid` started, in clock ticks since boot (`/proc/<pid>/stat`, field 22): with the pid, it names one
/// process, never a later one that reuses the number.
fn process_start(pid: u32) -> Option<u64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The command name, in parentheses, may hold spaces; the fields after it do not.
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(19)?.parse().ok()
}

/// Stops the `wl-copy` processes a previous service left serving text that was to be cleared (it crashed or was
/// killed before it could), from the record in `runtime_dir`, then removes the record. Only a service that holds
/// the instance lock calls it, so it never stops a running service's processes.
pub fn stop_left_behind(runtime_dir: &std::path::Path) {
    let record = runtime_dir.join(SERVED_FILE);
    let Ok(list) = std::fs::read_to_string(&record) else {
        return;
    };
    for line in list.lines() {
        let mut fields = line.split_whitespace();
        let (Some(Ok(pid)), Some(Ok(start))) = (
            fields.next().map(str::parse::<u32>),
            fields.next().map(str::parse::<u64>),
        ) else {
            continue;
        };
        if process_start(pid) == Some(start)
            && let Some(pid) = rustix::process::Pid::from_raw(pid as i32)
        {
            let _ = rustix::process::kill_process(pid, rustix::process::Signal::TERM);
        }
    }
    let _ = std::fs::remove_file(record);
}

/// The desktop's clipboard: `arboard`, then the command-line tools.
pub struct SystemClipboard {
    /// Created on first use and kept, so it keeps serving what it set; dropped after an error, so the next copy
    /// tries a fresh one (the desktop may have come up since), and by a clear.
    arboard: Arc<Owned<arboard::Clipboard>>,
    /// The clear delay ([`Clipboard::set_clear_after`]).
    clear_after: Mutex<Option<Duration>>,
    generations: Arc<Generations>,
    timer: Arc<Timer>,
    /// The `wl-copy --foreground` processes serving text that is to be cleared. They end with the service
    /// ([`Clipboard::release`]), so the text does not outlive a clear that was asked for.
    served: Arc<Mutex<Served>>,
    /// Why arboard may not be used at all: a `DISPLAY` that is not on this machine, which arboard would reach
    /// over plain TCP (it falls back to X11 also when Wayland is there but has no data-control).
    arboard_refused: Option<String>,
    /// How a copy goes through arboard ([`SystemClipboard::try_arboard`]; a fake in unit tests).
    arboard_set: ArboardSet,
    commands: CommandClipboard,
}

type ArboardSet = fn(&mut Option<arboard::Clipboard>, &str) -> Result<(), String>;

impl Default for SystemClipboard {
    fn default() -> Self {
        SystemClipboard::new(None)
    }
}

impl SystemClipboard {
    /// The session's clipboard. With `runtime_dir`, the `wl-copy` processes serving text that is to be cleared are
    /// recorded there; the service stops those a previous one left once it holds the instance lock
    /// ([`stop_left_behind`]).
    pub fn new(runtime_dir: Option<std::path::PathBuf>) -> SystemClipboard {
        let display = std::env::var("DISPLAY").ok().filter(|d| !d.is_empty());
        SystemClipboard {
            arboard: Arc::default(),
            clear_after: Mutex::new(clear_after(crate::config::defaults().clipboard_clear_s)),
            generations: Arc::default(),
            timer: Arc::default(),
            served: Arc::new(Mutex::new(Served {
                record: runtime_dir.map(|d| d.join(SERVED_FILE)),
                ..Served::default()
            })),
            arboard_refused: display.filter(|d| !local_display(d)).map(|d| {
                format!(
                    "DISPLAY={d} is on another host; Earful uses only a display on this machine"
                )
            }),
            arboard_set: SystemClipboard::try_arboard,
            commands: CommandClipboard::for_session(),
        }
    }
}

/// Whether an X11 `DISPLAY` names a display on this machine: `:N`, `unix:N`, `unix/:N` or an absolute socket path
/// (`/tmp/launch-x/org.xquartz:0`), or a loopback host, `localhost`, `127.0.0.1` or `::1` (also `[::1]`, and
/// with a `tcp/` prefix), each with an optional `.S` screen. Loopback stays because `ssh -X` sets `localhost:N`,
/// which reaches the person's own display through the SSH tunnel. Any other host, the machine's own name
/// included, would get the text in cleartext.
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
    /// Sets `text` through arboard and returns the copy's generation, taken under the same lock as the copy.
    fn set_with_arboard(&self, text: &str) -> Result<u64, String> {
        if let Some(why) = &self.arboard_refused {
            return Err(why.clone());
        }
        self.arboard.set(&self.generations, |slot| {
            let first = (self.arboard_set)(slot, text);
            let Err(first) = first else { return Ok(()) };
            // One reconnect per copy: the X connection may have been lost, or another client stopped arboard's
            // serving thread (text-out A1).
            reset_arboard(slot.take());
            (self.arboard_set)(slot, text).map_err(|again| {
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

    /// Sets `text` through a tool that serves it until it is stopped, and schedules the stop.
    fn set_served(&self, text: &str, after: Duration) -> Result<(), ClipboardError> {
        let child = self.commands.set_text_served(text, true)?;
        let generation = self.generations.next();
        // A copy through a tool replaces what arboard served; its clear must not take arboard's next copy.
        self.arboard.disown(&self.generations);
        let Some(child) = child else {
            // Set, and replaced already, or by a tool that serves on its own: nothing to stop.
            self.timer.cancel();
            return Ok(());
        };
        // The list's lock is held until the child is in it, so the clear cannot miss it.
        self.served
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .add(generation, child);
        let served = Arc::clone(&self.served);
        self.timer.schedule(after, move || {
            served
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .stop(generation);
        });
        Ok(())
    }
}

/// Drops `clipboard` so that the next `arboard::Clipboard::new()` connects afresh. arboard 3.7 keeps one global X11
/// instance and tears it down only when a dropped handle sees exactly three owners (the global, its serving thread
/// and that handle). Once the serving thread has exited, the last handle sees two, so the dead instance would be
/// handed out for ever. Dropping a second handle while this one is held gives it the three; when the thread is still
/// alive the extra handle is the fourth owner and dropping `clipboard` after it does the usual teardown. Any other
/// live `arboard::Clipboard` in the process turns this into a no-op, so `SystemClipboard` holds the only one.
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
        self.timer.stop();
        self.arboard.disown(&self.generations);
        self.served
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .release();
    }

    fn set_text(&self, text: &str) -> Result<(), ClipboardError> {
        // Every caller sanitises and joins lines already; this keeps a new one from forgetting (ADR 0013,
        // always-join-lines design 2).
        let text = &text::for_clipboard(text);
        let after = *self.clear_after.lock().unwrap_or_else(|e| e.into_inner());
        // With a clear due and Wayland, `wl-copy --foreground` first: it can be stopped, so the text is cleared
        // also on compositors with data-control, where arboard's copy cannot be (harden-dependency-use design 10).
        let mut tried = Vec::new();
        if let Some(after) = after
            && self.commands.serves()
        {
            match self.set_served(text, after) {
                Ok(()) => return Ok(()),
                Err(ClipboardError::Unavailable(why)) => tried.push(why),
            }
        }
        match self.set_with_arboard(text) {
            Ok(generation) => {
                // Dropping the instance clears the X11 selection only while Earful still owns it, because the
                // history hint is set (arboard's X11 `Drop`), so it never wipes what the person copied since.
                // On Wayland the instance holds nothing and the text stays until replaced: arboard and
                // wl-clipboard-rs offer no way to stop serving it.
                match after {
                    Some(after) => {
                        let arboard = Arc::clone(&self.arboard);
                        self.timer
                            .schedule(after, move || drop(arboard.take_if(generation)));
                    }
                    None => self.timer.cancel(),
                }
                return Ok(());
            }
            Err(e) => tried.insert(0, format!("arboard: {e}")),
        }
        if after.is_some() && self.commands.serves() {
            return Err(ClipboardError::Unavailable(tried.join("; ")));
        }
        let served = self.commands.set_text_served(text, false);
        self.arboard.disown(&self.generations);
        self.timer.cancel();
        served
            .map(|_| ())
            .map_err(|ClipboardError::Unavailable(commands)| {
                tried.push(commands);
                ClipboardError::Unavailable(tried.join("; "))
            })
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

    /// Whether these tools can serve the text as Earful's child, so it can be cleared ([`Self::with_foreground`]).
    fn serves(&self) -> bool {
        !self.foreground.is_empty()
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
                Ok(child) => return Ok(child),
                Err(e) => tried.push(format!("{}: {e}", command[0].to_string_lossy())),
            }
        }
        Err(ClipboardError::Unavailable(tried.join("; ")))
    }

    /// Runs a tool that reads the text and then keeps serving it, returned while it serves. It has succeeded once it
    /// has read all of it and is still running a moment later. One that exits by then with a failure refused
    /// (an older `wl-copy` refusing `--sensitive`); one that exits successfully after reading the text set it and
    /// was replaced already (`wl-copy` exits 0 when its selection is cancelled), which is `Ok(None)`: trying the
    /// next tool would overwrite what was copied since.
    fn run_serving(command: &[OsString], text: &str) -> io::Result<Option<Child>> {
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
        let wrote = matches!(written.recv_timeout(COMMAND_TIMEOUT), Ok(Ok(())));
        let deadline = Instant::now() + SERVING_SETTLE;
        let exited = loop {
            if let Some(status) = child.try_wait()? {
                break Some(status);
            }
            if Instant::now() >= deadline {
                break None;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        match (exited, wrote) {
            (None, true) => Ok(Some(child)),
            (None, false) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(io::Error::other("did not read the text"))
            }
            (Some(status), true) if status.success() => Ok(None),
            (Some(status), _) => Err(io::Error::other(format!("exited with {status}"))),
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
        match self.clipboard.set_text(&text::for_clipboard(text)) {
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
    use std::os::unix::process::ExitStatusExt;
    use std::path::{Path, PathBuf};

    #[test]
    fn clipboard_sink_copies() {
        let clipboard = Arc::new(FakeClipboard::default());
        let sink = ClipboardSink::new(clipboard.clone());
        assert_eq!(sink.check(None), Ok(()));
        assert_eq!(
            sink.deliver("two\r\n\nlines\n", &DeliverOptions::default()),
            delivery(OutcomeCode::Copied)
        );
        assert_eq!(
            clipboard.copied(),
            vec!["two lines"],
            "one line: a paste into a terminal must not submit (always-join-lines design 2)"
        );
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

    /// A scratch folder for fake clipboard tools, and the fakes that block forever, which it kills when dropped.
    struct Scratch(PathBuf, crate::hang::Fakes);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir = std::env::temp_dir().join(format!("snk-clip-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let fakes = crate::hang::Fakes::new();
            Scratch(dir, fakes)
        }

        /// A shell command that blocks forever: see `Fakes::hang`.
        fn hang(&self) -> String {
            self.1.hang()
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
            self.1.kill();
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
        let mut clipboard = with_arboard(commands, |_, _| Err("not in this test".into()));
        clipboard.arboard_refused = Some(
            "DISPLAY=otherhost:0 is on another host; Earful uses only a display on this machine"
                .into(),
        );
        clipboard
    }

    /// The system clipboard with a fake arboard, `set`, and `commands`.
    fn with_arboard(commands: CommandClipboard, set: ArboardSet) -> SystemClipboard {
        SystemClipboard {
            arboard: Arc::default(),
            clear_after: Mutex::new(None),
            generations: Arc::default(),
            timer: Arc::default(),
            served: Arc::default(),
            arboard_refused: None,
            arboard_set: set,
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
                    "cat > '{}'; echo $$ > '{}'; exec {}",
                    out.display(),
                    pid.display(),
                    s.hang()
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
                "cat > '{}'; echo $$ > '{}'; exec {}",
                out.display(),
                pid.display(),
                s.hang()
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
    fn an_older_copys_clear_never_takes_a_newer_copy_in_progress() {
        // Copy A's clear comes due while copy B is being set (B holds the instance, as arboard does during the X
        // round trip). It must not take B's instance once B is done.
        let (owned, generations) = (
            Arc::new(Owned::<&str>::default()),
            Arc::new(Generations::default()),
        );
        let a = owned
            .set(&generations, |v| {
                *v = Some("a");
                Ok::<_, ()>(())
            })
            .unwrap();
        let (inside_tx, inside) = std::sync::mpsc::channel();
        let (go_tx, go) = std::sync::mpsc::channel::<()>();
        let copy_b = {
            let (owned, generations) = (Arc::clone(&owned), Arc::clone(&generations));
            std::thread::spawn(move || {
                owned.set(&generations, |v| {
                    inside_tx.send(()).unwrap();
                    go.recv().unwrap();
                    *v = Some("b");
                    Ok::<_, ()>(())
                })
            })
        };
        inside.recv().unwrap();
        let clear_a = {
            let owned = Arc::clone(&owned);
            std::thread::spawn(move || owned.take_if(a))
        };
        std::thread::sleep(Duration::from_millis(50));
        go_tx.send(()).unwrap();
        let b = copy_b.join().unwrap().unwrap();
        assert_eq!(clear_a.join().unwrap(), None, "copy A's clear took copy B");
        assert_eq!(owned.take_if(b), Some("b"));
    }

    #[test]
    fn only_the_newest_copys_clear_runs_and_one_timer_thread_serves_them_all() {
        let timer = Arc::new(Timer::default());
        let (cleared_tx, cleared) = std::sync::mpsc::channel();
        for copy in 1..=20 {
            let cleared_tx = cleared_tx.clone();
            timer.schedule(Duration::from_millis(100), move || {
                cleared_tx.send(copy).unwrap();
            });
        }
        assert_eq!(cleared.recv_timeout(Duration::from_secs(5)), Ok(20));
        assert!(
            cleared.recv_timeout(Duration::from_millis(300)).is_err(),
            "an older copy's clear ran"
        );
        // A clear dropped by a copy that is kept, or by the service exiting, does not run.
        timer.schedule(Duration::from_millis(50), {
            let cleared_tx = cleared_tx.clone();
            move || cleared_tx.send(0).unwrap()
        });
        timer.cancel();
        timer.schedule(Duration::from_millis(50), move || {
            cleared_tx.send(0).unwrap()
        });
        timer.stop();
        assert!(cleared.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn with_a_clear_on_wayland_wl_copy_serves_before_arboard_and_arboard_after_it() {
        // On data-control compositors arboard succeeds but cannot clear; `wl-copy --foreground` can.
        let s = Scratch::new("order");
        let out = s.path("copied");
        let serve = s.tool(
            "serve",
            &format!("cat > '{}'; exec {}", out.display(), s.hang()),
        );
        let clipboard = with_arboard(
            CommandClipboard::with_foreground(vec![], vec![serve]),
            |_, _| Ok(()),
        );
        clipboard.set_clear_after(Some(Duration::from_secs(60)));
        assert_eq!(clipboard.set_text("secret"), Ok(()));
        assert_eq!(read(&out), "secret", "arboard was used before wl-copy");
        // Without a clear, arboard comes first again (it serves without a process).
        let _ = std::fs::remove_file(&out);
        clipboard.set_clear_after(None);
        assert_eq!(clipboard.set_text("kept"), Ok(()));
        assert_eq!(read(&out), "");
        // A serving tool that fails falls back to arboard.
        let broken = s.tool("broken", "exit 1");
        let clipboard = with_arboard(
            CommandClipboard::with_foreground(vec![], vec![broken]),
            |_, _| Ok(()),
        );
        clipboard.set_clear_after(Some(Duration::from_secs(60)));
        assert_eq!(clipboard.set_text("x"), Ok(()));
    }

    #[test]
    fn a_tool_replaced_while_it_settles_counts_as_copied_and_the_next_does_not_overwrite() {
        // wl-copy exits 0 when another program copies right after it; the next command would replace that copy.
        let s = Scratch::new("replaced");
        let next = s.path("next");
        let replaced = s.tool("replaced", "cat > /dev/null; exit 0");
        let after = s.tool(
            "after",
            &format!("cat > '{}'; exec {}", next.display(), s.hang()),
        );
        let clipboard = without_arboard(CommandClipboard::with_foreground(
            vec![],
            vec![replaced, after],
        ));
        clipboard.set_clear_after(Some(Duration::from_secs(60)));
        assert_eq!(clipboard.set_text("x"), Ok(()));
        assert_eq!(read(&next), "", "the next command overwrote the newer copy");
    }

    #[test]
    fn a_copy_that_finishes_after_the_service_released_the_clipboard_does_not_serve() {
        let s = Scratch::new("late");
        let pid = s.path("pid");
        let mut served = Served::default();
        served.release();
        let child = s.1.spawn(Command::new("/bin/sh").args([
            "-c",
            &format!("echo $$ > '{}'; exec sleep infinity", pid.display()),
        ]));
        let deadline = Instant::now() + Duration::from_secs(5);
        while read(&pid).is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        served.add(1, child);
        assert!(
            !alive(read(&pid).trim()),
            "a late copy outlived the service"
        );
    }

    #[test]
    fn tools_a_crashed_service_left_serving_are_stopped_when_it_starts_again() {
        let s = Scratch::new("left");
        let spawn = || {
            s.1.spawn(Command::new("sleep").arg("infinity").stdin(Stdio::null()))
        };
        let mut other = spawn();
        let mut served = Served {
            record: Some(s.path(SERVED_FILE)),
            ..Served::default()
        };
        served.add(1, spawn());
        // The crash: the service is gone without stopping it, and the record stays.
        let (_, mut left) = served.children.pop().unwrap();
        drop(served);
        let record = read(&s.path(SERVED_FILE));
        assert!(record.starts_with(&format!("{} ", left.id())), "{record}");
        // A process whose start time does not match is not one Earful started.
        std::fs::write(s.path(SERVED_FILE), format!("{record}{} 1\n", other.id())).unwrap();
        stop_left_behind(&s.0);
        assert!(
            left.wait().unwrap().signal().is_some(),
            "the left-behind tool was not stopped"
        );
        assert_eq!(
            other.try_wait().unwrap(),
            None,
            "an unrelated process was stopped"
        );
        assert!(!s.path(SERVED_FILE).exists());
        other.kill().unwrap();
        other.wait().unwrap();
    }

    #[test]
    fn a_tool_that_exits_at_once_is_not_serving_and_the_next_is_tried() {
        // An older wl-copy refuses `--sensitive` and exits; the next command, without it, serves.
        let s = Scratch::new("serving");
        let out = s.path("copied");
        let refuses = s.tool("refuses", "cat > /dev/null; exit 1");
        let serves = s.tool(
            "serves",
            &format!("cat > '{}'; exec {}", out.display(), s.hang()),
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
        let hang = s.tool("hang", &format!("cat > /dev/null; exec {}", s.hang()));
        assert!(crate::hang::within("the copy", move || {
            CommandClipboard::new(vec![hang]).set_text("x").is_err()
        }));
    }

    /// Like xclip and wl-copy: the tool forks a server that keeps running, and exits.
    fn forks_a_server(s: &Scratch, out: &Path) -> Vec<OsString> {
        s.tool(
            "tool",
            &format!("cat > '{}'; ({} &) ; exit 0", out.display(), s.hang()),
        )
    }

    #[test]
    fn a_tool_that_stays_behind_does_not_hold_up_the_copy() {
        let s = Scratch::new("fork");
        let out = s.path("served");
        let tool = forks_a_server(&s, &out);
        assert_eq!(
            crate::hang::within("the copy", move || CommandClipboard::new(vec![tool])
                .set_text("x")),
            Ok(())
        );
    }

    #[test]
    fn a_fake_that_has_not_reached_its_own_group_is_killed_too() {
        // Started as a product starts one, and held before its `setsid` (its stdin is never written): the guard is
        // dropped before the fake could say where it runs.
        let fakes = crate::hang::Fakes::new();
        let mut held = Command::new("/bin/sh")
            .args(["-c", &format!("read -r _; exec {}", fakes.hang())])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let _stdin = held.stdin.take();
        drop(fakes);
        let mut status = None;
        crate::hang::wait(|| {
            status = held.try_wait().unwrap();
            status.is_some()
        });
        if status.is_none() {
            let _ = held.kill();
            let _ = held.wait();
        }
        assert_eq!(
            status.and_then(|s| s.signal()),
            Some(9),
            "the held fake survived"
        );
    }

    /// Marks the processes of `a_failed_test_leaves_no_fake_behind`'s inner test, which inherit it.
    const LEFT_MARK: &str = "EARFUL_TEST_LEFT_BEHIND";

    #[test]
    fn a_failed_test_leaves_no_fake_behind() {
        // The inner test runs in a test process of its own, starts a fake that never ends and fails.
        let mark = format!("{}", std::process::id());
        let inner = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "--ignored",
                "sink::clipboard::tests::fails_with_its_fake_running",
            ])
            .env(LEFT_MARK, &mark)
            .output()
            .unwrap();
        assert!(
            String::from_utf8_lossy(&inner.stdout).contains("1 failed"),
            "{}",
            String::from_utf8_lossy(&inner.stdout)
        );
        let gone = crate::hang::wait(|| crate::hang::left_behind(LEFT_MARK, &mark).is_empty());
        let left = crate::hang::left_behind(LEFT_MARK, &mark);
        for pid in &left {
            let _ = Command::new("kill")
                .arg("-KILL")
                .arg(pid.to_string())
                .status();
        }
        assert!(gone, "the failed test left {left:?} running");
    }

    #[test]
    #[ignore = "a_failed_test_leaves_no_fake_behind runs it, and expects it to fail"]
    fn fails_with_its_fake_running() {
        let s = Scratch::new("left-behind");
        let out = s.path("served");
        assert_eq!(
            CommandClipboard::new(vec![forks_a_server(&s, &out)]).set_text("x"),
            Ok(())
        );
        panic!("the inner test fails with its fake running");
    }
}
