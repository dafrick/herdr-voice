//! A watchdog per test fixture (#158): every process the fixture starts carries its mark, a variable in the
//! environment, and when the fixture is dropped, or the test process dies in any way (a failed assertion, a hang
//! killed by a timeout, Ctrl-C, SIGKILL), the watchdog kills every process that still carries the mark and removes
//! the fixture's folder. A daemon that leaves the test's process tree (`hc server start`'s herdr-core) is found
//! too. Pick a mark the processes keep: herdr-core starts a joined machine's core with a cleaned environment that
//! keeps the XDG folders but not a variable of ours, so a core's mark is its `XDG_RUNTIME_DIR`.
//!
//! The watchdog is a shell in a process group of its own, so Ctrl-C at the terminal does not reach it. It waits
//! for the end of its stdin, a pipe only this process holds (Rust opens pipes close-on-exec), so the pipe ends when
//! the fixture is dropped or this process dies. No `unsafe` (`PR_SET_PDEATHSIG` would need it in `pre_exec`).

use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

/// The variable of the mark [`Reaper::marked`] makes.
pub const VAR: &str = "EARFUL_TEST_REAP";

/// Waits for the end of stdin, then kills every process whose environment holds `$1` exactly (the shell itself and
/// what it runs do not), until none is left, then removes `$2` when given. `/proc` shows zombies with no
/// environment, so they do not count. A pid is killed only while it still carries the mark and has the start time
/// (field 22 of its stat) it had before that check, so a pid reused since the scan is left alone.
const WATCHDOG: &str = r#"mark=$1
started() {
  read -r line 2>/dev/null <"/proc/$1/stat" || return 1
  set -- ${line##*) }
  shift 19
  echo "$1"
}
cat >/dev/null
i=0
while [ "$i" -lt 600 ]; do
  left=
  for e in $(grep -lzxF -- "$mark" /proc/[0-9]*/environ 2>/dev/null); do
    p=${e#/proc/}
    p=${p%/environ}
    s=$(started "$p") &&
      grep -qzxF -- "$mark" "$e" 2>/dev/null &&
      [ "$(started "$p")" = "$s" ] &&
      kill -KILL "$p" 2>/dev/null &&
      left=1
  done
  [ -z "$left" ] && break
  i=$((i + 1))
  sleep 0.1 # // timing: a poll interval between kills, bounded by the count; not a limit
done
if [ -n "${2:-}" ]; then rm -rf -- "$2"; fi
"#;

/// The watchdog of one fixture. Dropping it kills what carries its mark and waits until that is done.
pub struct Reaper {
    var: String,
    value: String,
    stdin: Option<ChildStdin>,
    child: Child,
}

impl Reaper {
    /// A watchdog for the processes this fixture marks with `EARFUL_TEST_REAP`, a value of its own; `folder`,
    /// when given, is removed after them.
    pub fn marked(folder: Option<&Path>) -> Reaper {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let value = format!(
            "{}.{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        Reaper::new(VAR, &value, folder)
    }

    /// A watchdog for the processes that carry `var=value`, a value no other fixture's processes have; `folder`,
    /// when given, is removed after them.
    pub fn new(var: &str, value: &str, folder: Option<&Path>) -> Reaper {
        // An empty value would mark every process that has `var` set to nothing.
        debug_assert!(!value.is_empty(), "a watchdog needs a mark");
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", WATCHDOG, "reaper", &format!("{var}={value}")])
            .args(folder)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = command.spawn().expect("/bin/sh for the test's watchdog");
        Reaper {
            var: var.to_owned(),
            value: value.to_owned(),
            stdin: child.stdin.take(),
            child,
        }
    }

    /// The mark: the variable and its value.
    pub fn mark(&self) -> (&str, &str) {
        (&self.var, &self.value)
    }
}

impl Drop for Reaper {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.wait();
    }
}
