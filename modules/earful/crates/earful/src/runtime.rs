//! The runtime folder (`$XDG_RUNTIME_DIR/earful`, 0700): the single-instance lock and `connection.json`
//! (ADR 0007, ADR 0009). Nothing here holds session state or text.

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

/// Creates the runtime folder if needed and makes it 0700. A path that is not a real folder (a symbolic link, a
/// file) is refused; `chmod` fails on a folder someone else owns, so that is refused too.
pub fn ensure_dir(dir: &Path) -> io::Result<()> {
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent)?;
    }
    match DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(err),
    }
    let meta = fs::symlink_metadata(dir)?;
    if !meta.file_type().is_dir() {
        return Err(io::Error::other(format!(
            "{} is not a folder",
            dir.display()
        )));
    }
    if meta.mode() & 0o777 != 0o700 {
        fs::set_permissions(dir, Permissions::from_mode(0o700))?;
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

/// Writes `connection.json` (0600) atomically: a temporary file in the same folder, then a rename over any file
/// a crashed service left.
pub fn write_connection(dir: &Path, info: &ConnectionInfo) -> io::Result<()> {
    let tmp = dir.join(format!(".{CONNECTION_FILE}.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&serde_json::to_vec(info).map_err(io::Error::other)?)?;
        file.sync_all()?;
        fs::rename(&tmp, dir.join(CONNECTION_FILE))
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

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("svc-runtime-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn folder_is_made_private() {
        let dir = temp_dir("mode");
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, Permissions::from_mode(0o755)).unwrap();
        ensure_dir(&dir).unwrap();
        assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o700);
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
