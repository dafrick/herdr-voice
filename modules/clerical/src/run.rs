//! Running the checked command: without a terminal (stdin an open, empty pipe) or in a pseudo-terminal that is
//! its controlling terminal, with a timeout, and finding processes it left behind.
//!
//! Each run starts as clerical itself in helper mode (`CLERICAL_EXEC`), which starts a new session, takes the
//! pseudo-terminal as its controlling terminal when there is one, and then becomes the command (exec). So the
//! command's process ID is also its session and process group ID, without any unsafe code.

use std::io::Read;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rustix::process::{Pid, Signal};

/// Every run gets this variable, so processes it leaves behind can be found.
const MARKER_VAR: &str = "CLERICAL_RUN";
/// Set to `tty` or `pipe`, it makes clerical the helper that starts a run (see the module docs).
const EXEC_VAR: &str = "CLERICAL_EXEC";
/// The helper's stderr line when the command cannot start, so the runner can report it as an error.
const EXEC_FAILED: &str = "clerical-exec-failed: ";
/// Variables that force or forbid color; removed so each run starts from the same place.
const COLOR_VARS: [&str; 3] = ["NO_COLOR", "CLICOLOR_FORCE", "FORCE_COLOR"];
/// How long output may keep arriving after the process exits (for example from a child it left behind).
const DRAIN: Duration = Duration::from_millis(300);

/// How one run is set up.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Spec {
    pub args: Vec<String>,
    /// Run in a pseudo-terminal (stdin and stdout, and the controlling terminal); stderr is always a pipe.
    pub tty: bool,
    /// Set `NO_COLOR=1`.
    pub no_color: bool,
}

#[derive(Debug, Clone)]
pub struct Outcome {
    /// The exit code, or `None` when the process was stopped (timeout) or killed by a signal.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

/// When clerical runs as the helper: start a session, take the terminal, become the command. `None` otherwise.
pub fn exec_helper() -> Option<ExitCode> {
    let mode = std::env::var(EXEC_VAR).ok()?;
    let argv: Vec<_> = std::env::args_os().skip(1).collect();
    let fail = |what: String| {
        eprintln!("{EXEC_FAILED}{what}");
        Some(ExitCode::from(127))
    };
    if argv.is_empty() {
        return fail("no command given".to_owned());
    }
    if let Err(e) = rustix::process::setsid() {
        return fail(format!("cannot start a session: {e}"));
    }
    if mode == "tty"
        && let Err(e) = rustix::process::ioctl_tiocsctty(std::io::stdin().as_fd())
    {
        return fail(format!("cannot take the terminal: {e}"));
    }
    let e = Command::new(&argv[0])
        .args(&argv[1..])
        .env_remove(EXEC_VAR)
        .exec();
    fail(format!("cannot run {}: {e}", argv[0].to_string_lossy()))
}

pub struct Runner {
    base: Vec<String>,
    timeout: Duration,
    marker: String,
    /// The session ID of every run (its process ID).
    sessions: Mutex<Vec<i32>>,
}

impl Runner {
    pub fn new(base: Vec<String>, timeout: Duration) -> Runner {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        Runner {
            base,
            timeout,
            marker: format!("{}-{nanos}", std::process::id()),
            sessions: Mutex::new(Vec::new()),
        }
    }

    /// The checked command as people would type it, with `args` after it.
    pub fn display(&self, args: &[String]) -> String {
        let program = std::path::Path::new(&self.base[0])
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| self.base[0].clone());
        let mut words = vec![program];
        words.extend(self.base[1..].iter().cloned());
        words.extend(args.iter().cloned());
        words.join(" ")
    }

    /// Run the checked command with `spec.args` after it.
    pub fn run(&self, spec: &Spec) -> Result<Outcome, String> {
        let mut argv = self.base.clone();
        argv.extend(spec.args.iter().cloned());
        self.run_argv(&argv, spec.tty, spec.no_color)
    }

    /// Run any command (the teardown) the same way, without a terminal.
    pub fn run_other(&self, argv: &[String]) -> Result<Outcome, String> {
        self.run_argv(argv, false, false)
    }

    fn run_argv(&self, argv: &[String], tty: bool, no_color: bool) -> Result<Outcome, String> {
        let helper =
            std::env::current_exe().map_err(|e| format!("cannot find the clerical binary: {e}"))?;
        let mut cmd = Command::new(helper);
        cmd.args(argv)
            .env(EXEC_VAR, if tty { "tty" } else { "pipe" })
            .env(MARKER_VAR, &self.marker)
            .env("TERM", "xterm-256color");
        for var in COLOR_VARS {
            cmd.env_remove(var);
        }
        if no_color {
            cmd.env("NO_COLOR", "1");
        }
        cmd.stderr(Stdio::piped());

        let stdout_reader: Box<dyn Read + Send>;
        let mut keep_stdin = None;
        if tty {
            let (master, slave) =
                open_pty().map_err(|e| format!("cannot open a pseudo-terminal: {e}"))?;
            let slave_in = slave
                .try_clone()
                .map_err(|e| format!("cannot open a pseudo-terminal: {e}"))?;
            cmd.stdin(Stdio::from(slave_in)).stdout(Stdio::from(slave));
            stdout_reader = Box::new(std::fs::File::from(master));
        } else {
            cmd.stdin(Stdio::piped()).stdout(Stdio::piped());
            stdout_reader = Box::new(std::io::empty());
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("cannot start a run of {}: {e}", argv[0]))?;
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(child.id() as i32);
        // Close our copies of the terminal's far end, so reading stops when the process exits.
        drop(cmd);
        let stdout_reader: Box<dyn Read + Send> = match child.stdout.take() {
            Some(pipe) => Box::new(pipe),
            None => stdout_reader,
        };
        // Keep stdin open and empty: a command that waits for input waits until the timeout.
        if let Some(stdin) = child.stdin.take() {
            keep_stdin = Some(stdin);
        }
        let stdout = collect(stdout_reader);
        let stderr = collect(Box::new(child.stderr.take().expect("stderr is piped")));

        let (code, timed_out) = self.wait(&mut child);
        drop(keep_stdin);
        let mut stdout = finish(stdout);
        if tty {
            stdout = stdout.replace("\r\n", "\n");
        }
        let stderr = finish(stderr);
        if code == Some(127)
            && let Some(what) = stderr.lines().find_map(|l| l.strip_prefix(EXEC_FAILED))
        {
            return Err(what.to_owned());
        }
        Ok(Outcome {
            code,
            stdout,
            stderr,
            timed_out,
        })
    }

    fn wait(&self, child: &mut Child) -> (Option<i32>, bool) {
        let start = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return (status.code(), false),
                Ok(None) if start.elapsed() < self.timeout => {
                    thread::sleep(Duration::from_millis(5))
                }
                _ => {
                    if let Some(pid) = Pid::from_raw(child.id() as i32) {
                        let _ = rustix::process::kill_process_group(pid, Signal::KILL);
                    }
                    let _ = child.wait();
                    return (None, true);
                }
            }
        }
    }

    /// Processes still running from any run, after the teardown: `(pid, command line)`. `Err` where clerical
    /// cannot look (it reads /proc, so Linux only).
    pub fn leftovers(&self) -> Result<Vec<(i32, String)>, String> {
        // Give processes the teardown just stopped a moment to go.
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            let found = self.find()?;
            if found.is_empty() || Instant::now() >= deadline {
                return Ok(found);
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Stop every process the runs left behind: by process ID where clerical can find them, and by the
    /// process group of every run.
    pub fn stop_leftovers(&self) {
        if let Ok(found) = self.find() {
            self.kill(&found.into_iter().map(|(pid, _)| pid).collect::<Vec<_>>());
        }
        let sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for pid in sessions.into_iter().filter_map(Pid::from_raw) {
            let _ = rustix::process::kill_process_group(pid, Signal::KILL);
        }
    }

    pub fn kill(&self, pids: &[i32]) {
        for pid in pids.iter().filter_map(|&p| Pid::from_raw(p)) {
            let _ = rustix::process::kill_process(pid, Signal::KILL);
        }
    }

    /// Live processes in a run's session or process group, or with the run's marker variable.
    #[cfg(target_os = "linux")]
    fn find(&self) -> Result<Vec<(i32, String)>, String> {
        let needle = format!("{MARKER_VAR}={}", self.marker);
        let sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let own = std::process::id() as i32;
        let entries = std::fs::read_dir("/proc").map_err(|e| format!("cannot read /proc: {e}"))?;
        let mut found = Vec::new();
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|n| n.parse::<i32>().ok())
            else {
                continue;
            };
            if pid == own {
                continue;
            }
            let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            // After the command name in parentheses: state, ppid, pgrp, session.
            let rest: Vec<&str> = stat
                .rsplit_once(')')
                .map(|(_, r)| r.split_whitespace().collect())
                .unwrap_or_default();
            if rest.first() == Some(&"Z") || rest.len() < 4 {
                continue;
            }
            let ids = [rest[2], rest[3]].map(|s| s.parse::<i32>().unwrap_or(0));
            let ours = ids.iter().any(|id| sessions.contains(id))
                || std::fs::read(entry.path().join("environ"))
                    .is_ok_and(|env| env.split(|&b| b == 0).any(|var| var == needle.as_bytes()));
            if ours {
                let cmdline = std::fs::read(entry.path().join("cmdline")).unwrap_or_default();
                let cmdline = String::from_utf8_lossy(&cmdline)
                    .replace('\0', " ")
                    .trim()
                    .to_owned();
                found.push((pid, cmdline));
            }
        }
        found.sort();
        Ok(found)
    }

    #[cfg(not(target_os = "linux"))]
    fn find(&self) -> Result<Vec<(i32, String)>, String> {
        Err("unsupported platform: finding leftover processes needs Linux (/proc)".to_owned())
    }
}

fn open_pty() -> rustix::io::Result<(OwnedFd, OwnedFd)> {
    use rustix::fs::{Mode, OFlags};
    use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};
    let master = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC)?;
    grantpt(&master)?;
    unlockpt(&master)?;
    let name = ptsname(&master, Vec::new())?;
    let slave = rustix::fs::open(
        name.as_c_str(),
        OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let size = rustix::termios::Winsize {
        ws_row: 24,
        ws_col: 80,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    rustix::termios::tcsetwinsize(&slave, size)?;
    Ok((master, slave))
}

type Collected = (Arc<Mutex<Vec<u8>>>, mpsc::Receiver<()>);

/// Read everything from `reader` on a thread into a shared buffer; the receiver hears when it reaches the end.
fn collect(mut reader: Box<dyn Read + Send>) -> Collected {
    let buf = Arc::new(Mutex::new(Vec::new()));
    let (tx, rx) = mpsc::channel();
    let shared = Arc::clone(&buf);
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                // A pseudo-terminal reports an error, not end of file, once its far end is closed.
                Ok(0) | Err(_) => break,
                Ok(n) => shared
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .extend_from_slice(&chunk[..n]),
            }
        }
        let _ = tx.send(());
    });
    (buf, rx)
}

/// The collected output. If a process the command left behind holds the stream open, what arrived so far.
fn finish((buf, done): Collected) -> String {
    let _ = done.recv_timeout(DRAIN);
    let bytes = buf.lock().unwrap_or_else(|e| e.into_inner()).clone();
    String::from_utf8_lossy(&bytes).into_owned()
}
