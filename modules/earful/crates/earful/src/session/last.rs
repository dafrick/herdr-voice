//! The last result (design 8, dictation-session spec "Last result is recoverable"): the text of the last
//! dictation that produced text, in `$XDG_RUNTIME_DIR/earful/last.json` (0600, written atomically), so it
//! survives idle exit and is gone at logout. It is the only text the service writes (architecture §4.3).

use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::Mutex;

use earful_proto::types::DictationResult;

/// The file's name in the runtime folder.
pub const LAST_FILE: &str = "last.json";

/// The largest `last.json` read; a five-minute transcript is a few kilobytes.
const MAX_BYTES: u64 = 4 * 1024 * 1024;

/// Where the last result is kept: `last.json` in a folder, or memory (in-process tests without a runtime
/// folder).
#[derive(Debug)]
pub struct LastStore {
    dir: Option<PathBuf>,
    memory: Mutex<Option<DictationResult>>,
}

impl LastStore {
    /// Keeps the result in `dir/last.json`; `None` keeps it in memory only.
    pub fn new(dir: Option<PathBuf>) -> LastStore {
        LastStore {
            dir,
            memory: Mutex::new(None),
        }
    }

    /// The kept result, or `None`. A file that cannot be read or parsed counts as none.
    pub fn get(&self) -> Option<DictationResult> {
        let memory = self.memory.lock().unwrap_or_else(|e| e.into_inner());
        match &self.dir {
            Some(dir) => read(dir),
            None => memory.clone(),
        }
    }

    /// Replaces the kept result.
    pub fn set(&self, result: &DictationResult) -> io::Result<()> {
        let mut memory = self.memory.lock().unwrap_or_else(|e| e.into_inner());
        match &self.dir {
            Some(dir) => crate::runtime::write_private(
                dir,
                LAST_FILE,
                &serde_json::to_vec(result).map_err(io::Error::other)?,
            ),
            None => {
                *memory = Some(result.clone());
                Ok(())
            }
        }
    }

    /// Deletes the kept result; later `result.*` calls find none.
    pub fn clear(&self) -> io::Result<()> {
        let mut memory = self.memory.lock().unwrap_or_else(|e| e.into_inner());
        *memory = None;
        match &self.dir {
            Some(dir) => match fs::remove_file(dir.join(LAST_FILE)) {
                Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err),
                _ => Ok(()),
            },
            None => Ok(()),
        }
    }
}

/// Reads `dir/last.json` (also without a service, for `earful last`), its text and original as one line.
pub fn read(dir: &std::path::Path) -> Option<DictationResult> {
    let path = dir.join(LAST_FILE);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    let mut kept: DictationResult = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    // Earful 0.1.1 kept line breaks; every result is one line now (always-join-lines design 2).
    kept.text = crate::sink::text::one_line(&kept.text).0;
    kept.raw = crate::sink::text::one_line(&kept.raw).0;
    Some(kept)
}

#[cfg(test)]
mod tests {
    use super::*;
    use earful_proto::types::{Outcome, OutcomeCode, Sink};
    use std::os::unix::fs::PermissionsExt;

    fn result(text: &str) -> DictationResult {
        DictationResult {
            id: "d1".into(),
            text: text.into(),
            raw: text.into(),
            sink: Sink::Return,
            target: None,
            outcome: Outcome {
                id: "d1".into(),
                code: OutcomeCode::Returned,
                reason: None,
                detail: None,
                notes: vec![],
                at: "2026-12-16T00:00:00Z".into(),
            },
        }
    }

    #[test]
    fn file_is_private_and_replaced_atomically() {
        let dir = std::env::temp_dir().join(format!("ses-last-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let store = LastStore::new(Some(dir.clone()));
        assert_eq!(store.get(), None);
        store.set(&result("one")).unwrap();
        store.set(&result("two")).unwrap();
        let mode = fs::metadata(dir.join(LAST_FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(store.get().unwrap().text, "two");
        let names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![LAST_FILE], "no temporary file is left");
        store.clear().unwrap();
        store.clear().unwrap();
        assert_eq!(store.get(), None);
        fs::write(dir.join(LAST_FILE), "not json").unwrap();
        assert_eq!(store.get(), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_multi_line_result_from_an_older_earful_is_read_as_one_line() {
        // Earful 0.1.1 kept line breaks (always-join-lines design 2).
        let dir = std::env::temp_dir().join(format!("ses-last-old-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut old = result("first\nsecond\n");
        old.raw = "first\r\n\nsecond".into();
        fs::write(dir.join(LAST_FILE), serde_json::to_vec(&old).unwrap()).unwrap();
        let kept = LastStore::new(Some(dir.clone())).get().unwrap();
        assert_eq!(
            (kept.text.as_str(), kept.raw.as_str()),
            ("first second", "first second")
        );
        let kept = read(&dir).unwrap();
        assert_eq!(
            kept.text, "first second",
            "`earful last` without a service too"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn memory_store() {
        let store = LastStore::new(None);
        store.set(&result("kept")).unwrap();
        assert_eq!(store.get().unwrap().text, "kept");
        store.clear().unwrap();
        assert_eq!(store.get(), None);
    }
}
