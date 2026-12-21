//! The hang ceiling, and fakes that block forever (nightly-performance design, "(c)"). Shared by the service tests
//! (`common`) and the unit tests in `src/` (`crate::hang`).

use std::path::{Path, PathBuf};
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

/// Records the fakes a test started, each in its own process group, and kills those groups when dropped: a test
/// that fails or panics part way leaves no fake behind. A test keeps it in its scratch guard.
pub struct Fakes {
    groups: PathBuf,
}

impl Fakes {
    /// Records into `dir`, the test's scratch folder.
    pub fn new(dir: &Path) -> Fakes {
        Fakes {
            groups: dir.join("fake-groups"),
        }
    }

    /// A shell command that blocks forever in a process group of its own, which is recorded. It keeps the pid of the
    /// shell that runs it (`exec`, and `setsid` does not fork in a process that leads no group), so a product that
    /// stops its child by pid still stops it. Use it as `…; exec <hang>` or `(<hang> &)`.
    pub fn hang(&self) -> String {
        format!(
            "setsid /bin/sh -c 'echo $$ >> \"$0\"; exec sleep infinity' '{}'",
            self.groups.display()
        )
    }

    /// Spawns `command` in a process group of its own, which is recorded.
    pub fn spawn(&self, command: &mut Command) -> Child {
        use std::io::Write;
        use std::os::unix::process::CommandExt;
        let child = command.process_group(0).spawn().unwrap();
        let mut groups = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.groups)
            .unwrap();
        writeln!(groups, "{}", child.id()).unwrap();
        child
    }

    /// The process groups recorded so far.
    pub fn groups(&self) -> Vec<i32> {
        std::fs::read_to_string(&self.groups)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.trim().parse().ok())
            .collect()
    }

    /// Kills the recorded groups. A scratch guard calls it before it removes the folder that holds the record.
    pub fn kill(&self) {
        for group in self.groups() {
            if let Some(group) = rustix::process::Pid::from_raw(group) {
                let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
            }
        }
    }
}

impl Drop for Fakes {
    fn drop(&mut self) {
        self.kill();
    }
}
