//! The hang ceiling, and fakes that block forever (nightly-performance design, "(c)"). Shared by the service tests
//! (`common`) and the unit tests in `src/` (`crate::hang`).

use std::process::{Child, Command};
use std::time::Duration;

/// How long a test waits for a state before it fails as hung. A passing test never waits this long: each wait ends
/// as soon as its state shows. Not a speed limit, so never lowered.
// timing: the hang ceiling itself
pub const HANG: Duration = Duration::from_secs(60);

/// Waits until `done` holds, up to `HANG`; false if it never did.
pub fn wait(mut done: impl FnMut() -> bool) -> bool {
    // timing: the deadline is the hang ceiling
    let deadline = std::time::Instant::now() + HANG;
    while !done() {
        // timing: the deadline is the hang ceiling
        if std::time::Instant::now() > deadline {
            return false;
        }
        // timing: a poll interval, not a limit
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

/// Runs `f` on a thread of its own and gives what it returns, up to `HANG`: for a call that must end, whatever
/// it waits on.
pub fn within<T: Send + 'static>(what: &str, f: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    match rx.recv_timeout(HANG) {
        Ok(value) => value,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => panic!("{what} did not end"),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => panic!("{what} panicked"),
    }
}

/// The processes still running that carry `name=value` in their environment: what a test whose processes inherit
/// it left behind. Zombies show no environment, so they do not count.
pub fn left_behind(name: &str, value: &str) -> Vec<u32> {
    let mark = format!("{name}={value}");
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<u32>().ok())
        .filter(|pid| *pid != std::process::id())
        .filter(|pid| {
            std::fs::read(format!("/proc/{pid}/environ"))
                .is_ok_and(|env| env.split(|b| *b == 0).any(|var| var == mark.as_bytes()))
        })
        .collect()
}

/// Kills the fakes a test started, each in its own process group, when dropped: a test that fails or panics part
/// way leaves no fake behind. A test keeps it in its scratch guard.
///
/// A fake that a product starts is found by a tag in its command line, which it carries from the moment it
/// exists, so a fake that has not yet reached its own group is found too. A fake the test spawns itself is known
/// by its pid, which is its group.
pub struct Fakes {
    tag: String,
    spawned: std::sync::Mutex<Vec<i32>>,
}

impl Fakes {
    pub fn new() -> Fakes {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Fakes {
            // A fixed width, so that no tag contains another. `sleep` adds it to `infinity`.
            tag: format!("0.{:010}{n:06}", std::process::id()),
            spawned: std::sync::Mutex::new(Vec::new()),
        }
    }

    /// A shell command that blocks forever in a process group of its own. It keeps the pid of the shell that runs
    /// it (`exec`, and `setsid` does not fork in a process that leads no group), so a product that stops its child
    /// by pid still stops it. Use it as `…; exec <hang>` or `(<hang> &)`.
    pub fn hang(&self) -> String {
        format!("setsid sleep infinity {}", self.tag)
    }

    /// Spawns `command` in a process group of its own.
    pub fn spawn(&self, command: &mut Command) -> Child {
        use std::os::unix::process::CommandExt;
        let child = command.process_group(0).spawn().unwrap();
        self.spawned.lock().unwrap().push(child.id() as i32);
        child
    }

    /// The running processes whose command line carries the tag.
    fn tagged(&self) -> Vec<rustix::process::Pid> {
        std::fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
            .filter(|pid| {
                std::fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|line| {
                    line.windows(self.tag.len())
                        .any(|w| w == self.tag.as_bytes())
                })
            })
            .filter_map(rustix::process::Pid::from_raw)
            .collect()
    }

    /// Kills the fakes and their groups, and reaps those the test spawned.
    pub fn kill(&self) {
        use rustix::process::{Pid, Signal, getpgid, kill_process, kill_process_group, waitpid};
        for pid in self.spawned.lock().unwrap().drain(..) {
            if let Some(pid) = Pid::from_raw(pid) {
                let _ = kill_process_group(pid, Signal::KILL);
                let _ = waitpid(Some(pid), rustix::process::WaitOptions::empty());
            }
        }
        let own = getpgid(None).ok();
        wait(|| {
            let tagged = self.tagged();
            for pid in &tagged {
                match getpgid(Some(*pid)) {
                    // Not yet in a group of its own: it still runs the shell before `setsid`.
                    Ok(group) if Some(group) != own => {
                        let _ = kill_process_group(group, Signal::KILL);
                    }
                    _ => {
                        let _ = kill_process(*pid, Signal::KILL);
                    }
                }
            }
            tagged.is_empty()
        });
    }
}

impl Default for Fakes {
    fn default() -> Fakes {
        Fakes::new()
    }
}

impl Drop for Fakes {
    fn drop(&mut self) {
        self.kill();
    }
}
