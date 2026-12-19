//! The runtime folder (`$XDG_RUNTIME_DIR/earful`, 0700): the single-instance lock and `connection.json`
//! (ADR 0007, ADR 0009), and the private file writer `last.json` also uses. Nothing here holds session state.

use std::fs::{self, DirBuilder, File, OpenOptions, Permissions, TryLockError};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The connection file's name.
pub const CONNECTION_FILE: &str = "connection.json";
/// The lock file's name.
pub const LOCK_FILE: &str = "earful.lock";

/// How to reach the running service: the contents of `connection.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectionInfo {
    /// `ws://127.0.0.1:<port>`.
    pub url: String,
    /// The token `hello` must carry: 256 random bits, hex.
    pub token: String,
    /// The service's process id.
    pub pid: u32,
}

/// Why the runtime folder cannot be used.
#[derive(Debug)]
pub enum DirError {
    /// `XDG_RUNTIME_DIR` (the folder's parent) does not exist; Earful does not create it.
    NoRuntimeDir(PathBuf),
    /// The folder is not a real folder (a symbolic link, a file) or its mode is not 0700.
    NotPrivate(PathBuf),
    /// Another user owns the folder.
    NotOwned(PathBuf),
    /// Creating or reading it failed.
    Io(io::Error),
}

impl std::fmt::Display for DirError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DirError::NoRuntimeDir(dir) => {
                write!(f, "XDG_RUNTIME_DIR ({}) does not exist", dir.display())
            }
            DirError::NotPrivate(dir) => {
                write!(f, "{} is not a folder with mode 0700", dir.display())
            }
            DirError::NotOwned(dir) => write!(f, "{} belongs to another user", dir.display()),
            DirError::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for DirError {}

impl From<io::Error> for DirError {
    fn from(err: io::Error) -> Self {
        DirError::Io(err)
    }
}

/// Creates the runtime folder (0700) if it is missing, inside an existing `XDG_RUNTIME_DIR`. An existing folder
/// must be a real folder, owned by this user, with mode 0700; anything else is refused, never repaired, since
/// someone else may have prepared it.
pub fn ensure_dir(dir: &Path) -> Result<(), DirError> {
    let parent = dir.parent().unwrap_or(Path::new("/"));
    if !parent.is_dir() {
        return Err(DirError::NoRuntimeDir(parent.to_path_buf()));
    }
    match DirBuilder::new().mode(0o700).create(dir) {
        // The umask may have taken bits away; it cannot have added any.
        Ok(()) => fs::set_permissions(dir, Permissions::from_mode(0o700))?,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(err.into()),
    }
    let meta = fs::symlink_metadata(dir)?;
    check_private(dir, &meta, rustix::process::getuid().as_raw())
}

/// Checks that `meta` (of `dir`) is a folder owned by `uid` with mode 0700.
pub fn check_private(dir: &Path, meta: &fs::Metadata, uid: u32) -> Result<(), DirError> {
    if !meta.file_type().is_dir() {
        return Err(DirError::NotPrivate(dir.to_path_buf()));
    }
    if meta.uid() != uid {
        return Err(DirError::NotOwned(dir.to_path_buf()));
    }
    if meta.mode() & 0o777 != 0o700 {
        return Err(DirError::NotPrivate(dir.to_path_buf()));
    }
    Ok(())
}

/// The single-instance lock: an exclusive `flock` on `earful.lock`, held for the life of the service.
#[derive(Debug)]
pub struct InstanceLock {
    file: File,
    path: PathBuf,
}

/// Why the lock was not taken.
#[derive(Debug)]
pub enum LockError {
    /// Another service holds it.
    Held,
    /// The file could not be opened or locked.
    Io(io::Error),
}

impl std::fmt::Display for LockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LockError::Held => write!(f, "another Earful service holds the lock"),
            LockError::Io(err) => write!(f, "cannot take the lock: {err}"),
        }
    }
}

impl std::error::Error for LockError {}

impl InstanceLock {
    /// Takes the lock without waiting. The service removes the lock file when it stops, so a starter may have
    /// locked a file that was just unlinked; after locking, the path must still name the locked file, or it
    /// tries again.
    pub fn acquire(dir: &Path) -> Result<InstanceLock, LockError> {
        let path = dir.join(LOCK_FILE);
        for _ in 0..10 {
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .open(&path)
                .map_err(LockError::Io)?;
            match file.try_lock() {
                Ok(()) => {}
                Err(TryLockError::WouldBlock) => return Err(LockError::Held),
                Err(TryLockError::Error(err)) => return Err(LockError::Io(err)),
            }
            let held = file.metadata().map_err(LockError::Io)?;
            match fs::symlink_metadata(&path) {
                Ok(now) if now.dev() == held.dev() && now.ino() == held.ino() => {
                    return Ok(InstanceLock { file, path });
                }
                Ok(_) => continue,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => return Err(LockError::Io(err)),
            }
        }
        Err(LockError::Io(io::Error::other(
            "the lock file kept changing",
        )))
    }

    /// Removes the lock file, then releases the lock.
    pub fn release(self) {
        let _ = fs::remove_file(&self.path);
        drop(self.file);
    }
}

/// Whether a service holds the instance lock in `dir`. A service takes it before it writes `connection.json` and
/// holds it until after it removes the file, so a connection file without a holder was left by a service that was
/// killed: whatever listens on its port now is not Earful. The check takes a shared lock for an instant; a service
/// starting at that very moment finds the lock taken and exits without an error, and its starter starts it again.
pub fn service_holds_lock(dir: &Path) -> bool {
    // Opened, never created: a probe after a clean stop must leave no lock file behind. The shared lock goes with
    // `file` at the end of this function.
    let file = match File::open(dir.join(LOCK_FILE)) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    match file.try_lock_shared() {
        Ok(()) => false,
        Err(TryLockError::WouldBlock) => true,
        // A file that cannot be locked: take the connection file at its word, as before this check.
        Err(TryLockError::Error(_)) => true,
    }
}

/// Writes `connection.json` (0600) atomically: a temporary file in the same folder, then a rename over any file
/// a crashed service left.
pub fn write_connection(dir: &Path, info: &ConnectionInfo) -> io::Result<()> {
    write_private(
        dir,
        CONNECTION_FILE,
        &serde_json::to_vec(info).map_err(io::Error::other)?,
    )
}

/// Writes `dir/name` (0600) atomically: a new temporary file in the same folder, synced, then renamed over the
/// old one, so a reader sees the old file or the new one, never a part.
pub fn write_private(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let tmp = dir.join(format!(".{name}.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, dir.join(name))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Reads `connection.json`; `None` when there is none or it cannot be parsed (a client then treats the service
/// as not running). The file is at most a few hundred bytes; anything larger is not ours.
pub fn read_connection(dir: &Path) -> Option<ConnectionInfo> {
    let path = dir.join(CONNECTION_FILE);
    if fs::symlink_metadata(&path).ok()?.len() > 4096 {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// Removes `connection.json` if it is the one this service wrote.
pub fn remove_connection(dir: &Path, token: &str) {
    if read_connection(dir).is_some_and(|info| info.token == token) {
        let _ = fs::remove_file(dir.join(CONNECTION_FILE));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lock_probe_creates_nothing_and_keeps_nothing() {
        let dir = temp_dir("probe");
        fs::create_dir_all(&dir).unwrap();
        assert!(!service_holds_lock(&dir));
        assert!(
            !dir.join(LOCK_FILE).exists(),
            "the probe created the lock file"
        );
        let held = InstanceLock::acquire(&dir).unwrap();
        assert!(service_holds_lock(&dir));
        drop(held);
        assert!(!service_holds_lock(&dir));
        // The probe released its shared lock: a service can take the lock right after it.
        let _again = InstanceLock::acquire(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("svc-runtime-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn new_folder_is_private() {
        let base = temp_dir("new");
        fs::create_dir_all(&base).unwrap();
        ensure_dir(&base.join("earful")).unwrap();
        assert_eq!(
            fs::metadata(base.join("earful")).unwrap().mode() & 0o777,
            0o700
        );
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn open_folder_is_refused() {
        let dir = temp_dir("mode");
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(ensure_dir(&dir), Err(DirError::NotPrivate(_))));
        assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o755);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_runtime_dir_is_not_created() {
        let base = temp_dir("missing");
        assert!(matches!(
            ensure_dir(&base.join("earful")),
            Err(DirError::NoRuntimeDir(_))
        ));
        assert!(!base.exists());
    }

    #[test]
    fn folder_of_another_user_is_refused() {
        let dir = temp_dir("owner");
        ensure_dir(&dir).unwrap();
        let meta = fs::symlink_metadata(&dir).unwrap();
        assert!(check_private(&dir, &meta, meta.uid()).is_ok());
        assert!(matches!(
            check_private(&dir, &meta, meta.uid() + 1),
            Err(DirError::NotOwned(_))
        ));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn symlink_is_refused() {
        let base = temp_dir("link");
        fs::create_dir_all(base.join("real")).unwrap();
        std::os::unix::fs::symlink(base.join("real"), base.join("earful")).unwrap();
        assert!(ensure_dir(&base.join("earful")).is_err());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn lock_is_exclusive_and_removed_on_release() {
        let dir = temp_dir("lock");
        ensure_dir(&dir).unwrap();
        let lock = InstanceLock::acquire(&dir).unwrap();
        assert_eq!(
            fs::metadata(dir.join(LOCK_FILE)).unwrap().mode() & 0o777,
            0o600
        );
        assert!(matches!(InstanceLock::acquire(&dir), Err(LockError::Held)));
        lock.release();
        assert!(!dir.join(LOCK_FILE).exists());
        InstanceLock::acquire(&dir).unwrap().release();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn connection_file_round_trip() {
        let dir = temp_dir("conn");
        ensure_dir(&dir).unwrap();
        let info = ConnectionInfo {
            url: "ws://127.0.0.1:1".into(),
            token: "ab".into(),
            pid: 7,
        };
        fs::write(dir.join(CONNECTION_FILE), "left by a crash").unwrap();
        write_connection(&dir, &info).unwrap();
        assert_eq!(read_connection(&dir), Some(info));
        assert_eq!(
            fs::metadata(dir.join(CONNECTION_FILE)).unwrap().mode() & 0o777,
            0o600
        );
        remove_connection(&dir, "other");
        assert!(dir.join(CONNECTION_FILE).exists());
        remove_connection(&dir, "ab");
        assert!(!dir.join(CONNECTION_FILE).exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        fs::remove_dir_all(&dir).unwrap();
    }
}
