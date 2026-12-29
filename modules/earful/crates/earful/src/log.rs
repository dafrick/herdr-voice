//! The service's log file (add-service-log design 1): every line the service logs goes to its stderr and, once
//! [`open`] ran, to `$XDG_STATE_HOME/earful/earful.log` (0600, in a 0700 folder) with the time in front. A file
//! that would pass [`CAP`] moves to `earful.log.1`, replacing the older one, so the two stay under 2 MiB. Nothing
//! logged holds dictated text, the token or audio (ADR 0013): callers pass only states, names and errors.

use std::fs::{self, DirBuilder, File, OpenOptions, Permissions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// The log file's name in its folder.
pub const FILE: &str = "earful.log";
/// The previous log, replaced at each move.
pub const OLD: &str = "earful.log.1";
/// The most bytes one file holds.
pub const CAP: u64 = 1024 * 1024;

/// `$XDG_STATE_HOME/earful`, or `$HOME/.local/state/earful`; `None` when neither is an absolute path.
pub fn dir() -> Option<PathBuf> {
    dir_from(|name| std::env::var_os(name))
}

fn dir_from(var: impl Fn(&str) -> Option<std::ffi::OsString>) -> Option<PathBuf> {
    let absolute = |name: &str| {
        var(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    absolute("XDG_STATE_HOME")
        .or_else(|| absolute("HOME").map(|home| home.join(".local").join("state")))
        .map(|state| state.join("earful"))
}

/// The log file `earful version` names: [`FILE`] in [`dir`].
pub fn path() -> Option<PathBuf> {
    dir().map(|dir| dir.join(FILE))
}

/// One open log file and how much it holds.
pub struct Log {
    dir: PathBuf,
    file: File,
    len: u64,
    cap: u64,
}

impl Log {
    /// Opens [`FILE`] in `dir` for appending, making `dir` (0700) and its parents; refuses a folder that is not
    /// private to this user, or a log that is not a regular file of this user's.
    pub fn open(dir: &Path, cap: u64) -> io::Result<Log> {
        private_dir(dir)?;
        let file = open_file(&dir.join(FILE))?;
        let len = file.metadata()?.len();
        let mut log = Log {
            dir: dir.to_path_buf(),
            file,
            len,
            cap,
        };
        if log.len >= cap {
            log.rotate()?;
        }
        Ok(log)
    }

    /// Appends `line` with the time in front, first moving the file to [`OLD`] if it would pass the cap.
    pub fn write(&mut self, now: SystemTime, line: &str) -> io::Result<()> {
        let text = format!("{} {line}\n", timestamp(now));
        if self.len > 0 && self.len + text.len() as u64 > self.cap {
            self.rotate()?;
        }
        self.file.write_all(text.as_bytes())?;
        self.len += text.len() as u64;
        Ok(())
    }

    fn rotate(&mut self) -> io::Result<()> {
        fs::rename(self.dir.join(FILE), self.dir.join(OLD))?;
        self.file = open_file(&self.dir.join(FILE))?;
        self.len = 0;
        Ok(())
    }
}

fn private_dir(dir: &Path) -> io::Result<()> {
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent)?;
    }
    match DirBuilder::new().mode(0o700).create(dir) {
        // The umask may have taken bits away; it cannot have added any.
        Ok(()) => fs::set_permissions(dir, Permissions::from_mode(0o700))?,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            // A folder of this user's made wider by hand or by another tool is narrowed, as the file is; a link or
            // another user's folder is refused below.
            let meta = fs::symlink_metadata(dir)?;
            if meta.file_type().is_dir()
                && meta.uid() == rustix::process::getuid().as_raw()
                && meta.mode() & 0o777 != 0o700
            {
                fs::set_permissions(dir, Permissions::from_mode(0o700))?;
            }
        }
        Err(err) => return Err(err),
    }
    let meta = fs::symlink_metadata(dir)?;
    crate::runtime::check_private(dir, &meta, rustix::process::getuid().as_raw())
        .map_err(|err| io::Error::other(err.to_string()))
}

/// Opens `path` to append, as a regular file of this user's with one name and mode 0600.
fn open_file(path: &Path) -> io::Result<File> {
    if let Ok(meta) = fs::symlink_metadata(path)
        && !meta.file_type().is_file()
    {
        return Err(io::Error::other(format!(
            "{} is not a regular file",
            path.display()
        )));
    }
    // O_NOFOLLOW: a link put in place after the check above is refused, not followed.
    let file = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.file_type().is_file()
        || meta.nlink() != 1
        || meta.uid() != rustix::process::getuid().as_raw()
    {
        return Err(io::Error::other(format!(
            "{} is not a file of this user's alone",
            path.display()
        )));
    }
    if meta.mode() & 0o777 != 0o600 {
        file.set_permissions(Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

/// `now` in UTC, to the second: `2026-12-29T21:30:00Z`.
fn timestamp(now: SystemTime) -> String {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (days, rest) = (secs / 86_400, secs % 86_400);
    // Days to a civil date (Howard Hinnant's algorithm), for dates after 1970.
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest / 60 % 60,
        rest % 60
    )
}

static LOG: OnceLock<Mutex<Log>> = OnceLock::new();

/// Opens the service's log in [`dir`] for [`line`]; once per process. A log that cannot be opened is said on stderr
/// and the service runs without one.
pub fn open() {
    let Some(dir) = dir() else {
        eprintln!(
            "earful: warning: no log file: neither XDG_STATE_HOME nor HOME is an absolute path"
        );
        return;
    };
    match Log::open(&dir, CAP) {
        Ok(log) => {
            if LOG.set(Mutex::new(log)).is_ok() {
                log_panics();
            }
        }
        Err(err) => eprintln!("earful: warning: no log file in {}: {err}", dir.display()),
    }
}

/// Logs `line`: on stderr and, once [`open`] ran, in the log file. It must not hold dictated text, the token or
/// audio.
pub fn line(line: &str) {
    eprintln!("{line}");
    to_file(line);
}

/// Adds a panic's place to the file, before the previous hook reports it on stderr. Its message is left out: it may
/// hold a formatted value (ADR 0013). `quiet::guarded` code, whose hook comes later, logs its own line instead.
fn log_panics() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let place = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_else(|| "an unknown place".into());
        // `try_lock`: a panic while this thread writes the log must not wait for itself.
        if let Some(Ok(mut log)) = LOG.get().map(Mutex::try_lock) {
            let _ = log.write(
                SystemTime::now(),
                &format!("earful: a thread panicked at {place}; its message is not logged here"),
            );
        }
        previous(info);
    }));
}

/// The prefix of the speech engine worker's stderr lines (`worker::stderr::clean`).
const WORKER: &str = "earful-transcribe: ";

/// Logs a line of the speech engine's owner (`worker::Setup::log`): its own lines as [`line`] does, the worker's
/// stderr on stderr only. A worker holds the transcript, and one that misbehaves could print it; the file keeps
/// none of what it prints (add-service-log design 2). Why a worker would not start reaches the file in the owner's
/// own line.
pub fn engine(text: &str) {
    if from_worker(text) {
        eprintln!("{text}");
    } else {
        line(text);
    }
}

fn from_worker(text: &str) -> bool {
    text.starts_with(WORKER)
}

/// Writes `line` to the log file only, for what stderr already shows another way (`serve`'s own error output).
pub fn to_file(line: &str) {
    if let Some(log) = LOG.get() {
        let mut log = log.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = log.write(SystemTime::now(), line);
    }
}

/// [`line`] with `format!` arguments.
#[macro_export]
macro_rules! log_line {
    ($($arg:tt)*) => {
        $crate::log::line(&format!($($arg)*))
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::Scratch;
    use std::time::Duration;

    fn at(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(secs) // timing: a fixed instant to format, not a wait
    }

    #[test]
    fn the_folder_follows_xdg_state_home_then_home() {
        let vars = |state: Option<&str>, home: Option<&str>| {
            let (state, home) = (state.map(String::from), home.map(String::from));
            dir_from(move |name| match name {
                "XDG_STATE_HOME" => state.clone().map(Into::into),
                "HOME" => home.clone().map(Into::into),
                _ => None,
            })
        };
        assert_eq!(
            vars(Some("/s"), Some("/h")),
            Some(PathBuf::from("/s/earful"))
        );
        assert_eq!(
            vars(Some("relative"), Some("/h")),
            Some(PathBuf::from("/h/.local/state/earful"))
        );
        assert_eq!(vars(None, Some("relative")), None);
    }

    #[test]
    fn lines_have_the_utc_time_in_front() {
        let scratch = Scratch::new("log-time");
        let dir = scratch.join("state").join("earful");
        let mut log = Log::open(&dir, CAP).unwrap();
        log.write(at(1_798_579_800), "earful: listening").unwrap();
        log.write(at(951_782_400), "earful: leap day").unwrap();
        assert_eq!(
            fs::read_to_string(dir.join(FILE)).unwrap(),
            "2026-12-29T21:30:00Z earful: listening\n2000-02-29T00:00:00Z earful: leap day\n"
        );
    }

    #[test]
    fn the_folder_is_0700_and_the_file_0600() {
        let scratch = Scratch::new("log-modes");
        let dir = scratch.join("state").join("earful");
        Log::open(&dir, CAP).unwrap();
        let mode = |p: &Path| fs::metadata(p).unwrap().mode() & 0o777;
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join(FILE)), 0o600);
        // A file left with a wider mode is narrowed.
        fs::set_permissions(dir.join(FILE), Permissions::from_mode(0o644)).unwrap();
        Log::open(&dir, CAP).unwrap();
        assert_eq!(mode(&dir.join(FILE)), 0o600);
    }

    #[test]
    fn the_workers_lines_stay_out_of_the_file_and_the_owners_go_in() {
        assert!(from_worker("earful-transcribe: something it printed"));
        assert!(!from_worker(
            "earful: warning: the speech engine stopped while idle (signal 6); a new one starts when needed"
        ));
    }

    #[test]
    fn a_wider_folder_of_this_users_is_narrowed() {
        let scratch = Scratch::new("log-narrowed");
        let open = scratch.join("open");
        fs::create_dir(&open).unwrap();
        fs::set_permissions(&open, Permissions::from_mode(0o755)).unwrap();
        Log::open(&open, CAP).unwrap();
        assert_eq!(fs::metadata(&open).unwrap().mode() & 0o777, 0o700);
    }

    #[test]
    fn a_linked_folder_or_a_linked_file_is_refused() {
        let scratch = Scratch::new("log-refused");
        let real = scratch.join("real");
        fs::create_dir(&real).unwrap();
        fs::set_permissions(&real, Permissions::from_mode(0o700)).unwrap();
        std::os::unix::fs::symlink(&real, scratch.join("linked")).unwrap();
        assert!(Log::open(&scratch.join("linked"), CAP).is_err());

        let dir = scratch.join("earful");
        Log::open(&dir, CAP).unwrap();
        fs::remove_file(dir.join(FILE)).unwrap();
        fs::write(scratch.join("elsewhere"), "").unwrap();
        std::os::unix::fs::symlink(scratch.join("elsewhere"), dir.join(FILE)).unwrap();
        assert!(Log::open(&dir, CAP).is_err());
        fs::remove_file(dir.join(FILE)).unwrap();
        fs::hard_link(scratch.join("elsewhere"), dir.join(FILE)).unwrap();
        assert!(Log::open(&dir, CAP).is_err());
    }

    #[test]
    fn a_full_file_moves_to_the_old_one_and_the_two_stay_under_twice_the_cap() {
        let scratch = Scratch::new("log-rotate");
        let dir = scratch.join("earful");
        let cap = 100;
        let mut log = Log::open(&dir, cap).unwrap();
        for i in 0..20 {
            log.write(at(0), &format!("line {i:02}")).unwrap();
        }
        let now = fs::read_to_string(dir.join(FILE)).unwrap();
        let old = fs::read_to_string(dir.join(OLD)).unwrap();
        assert!(
            now.len() as u64 <= cap && old.len() as u64 <= cap,
            "{now:?} {old:?}"
        );
        assert!(now.ends_with("line 19\n"), "{now:?}");
        assert!(
            old.ends_with(&format!("line {:02}\n", 19 - now.lines().count())),
            "{old:?}"
        );
        assert_eq!(fs::metadata(dir.join(OLD)).unwrap().mode() & 0o777, 0o600);

        // A file already at the cap moves when the next service opens it.
        drop(log);
        fs::write(dir.join(FILE), "x".repeat(cap as usize)).unwrap();
        let mut log = Log::open(&dir, cap).unwrap();
        log.write(at(0), "fresh").unwrap();
        assert_eq!(
            fs::read_to_string(dir.join(OLD)).unwrap(),
            "x".repeat(cap as usize)
        );
        assert_eq!(
            fs::read_to_string(dir.join(FILE)).unwrap(),
            "1970-01-01T00:00:00Z fresh\n"
        );
    }
}
