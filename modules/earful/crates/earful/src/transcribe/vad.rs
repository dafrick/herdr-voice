//! The voice activity model's file (design 18): where it belongs and whether it is there. Silero VAD itself runs only
//! in the engine worker, `earful-transcribe` (isolate-speech-engine design 1).

use std::path::{Path, PathBuf};

// The model itself (file, URL, SHA-256, size) is the catalogue's companion entry (design 6): Silero VAD v6.2.0,
// MIT, 885 kB, installed into the models folder with every Whisper model.
use crate::models::catalogue::{VAD_FILE, VAD_SIZE_BYTES};

/// The state of a VAD model file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VadFile {
    /// Present with the expected size (`Models` checks its SHA-256).
    Ready,
    /// Not there: requests fail until a model install adds it.
    Missing,
    /// Present but not the expected file (truncated, or another file); it must be installed again.
    Damaged(String),
}

/// Where the VAD model belongs for the Whisper model at `whisper_model`: next to it.
pub fn model_path(whisper_model: &Path) -> PathBuf {
    whisper_model.with_file_name(VAD_FILE)
}

/// Checks the VAD model file at `path` without loading it.
pub fn check_file(path: &Path) -> VadFile {
    match std::fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => VadFile::Missing,
        Err(e) => VadFile::Damaged(format!("cannot read it: {e}")),
        Ok(m) if !m.is_file() => VadFile::Damaged("not a file".into()),
        Ok(m) if m.len() != VAD_SIZE_BYTES => VadFile::Damaged(format!(
            "{} bytes, expected {VAD_SIZE_BYTES}: truncated or another file",
            m.len()
        )),
        Ok(_) => VadFile::Ready,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::catalogue;

    /// A path that does not exist yet, in a folder that goes with the first value (#219).
    fn temp(name: &str) -> (crate::scratch::Scratch, PathBuf) {
        let dir = crate::scratch::Scratch::new(&format!("vad-unit-{name}"));
        let path = dir.join("vad.bin");
        (dir, path)
    }

    #[test]
    fn missing_damaged_and_ready_files() {
        let (_dir, path) = temp("check");
        assert_eq!(check_file(&path), VadFile::Missing);
        std::fs::write(&path, [0u8; 1000]).unwrap();
        let VadFile::Damaged(why) = check_file(&path) else {
            panic!("a truncated file is damaged")
        };
        assert!(
            why.contains("1000 bytes") && why.contains("885098"),
            "{why}"
        );
        // Right size but not a model: the size check passes; `Models` checks the SHA-256, the worker the content.
        std::fs::write(&path, vec![0u8; VAD_SIZE_BYTES as usize]).unwrap();
        assert_eq!(check_file(&path), VadFile::Ready);
        assert_eq!(
            model_path(Path::new("/m/ggml-base.bin")),
            Path::new("/m").join(VAD_FILE)
        );
    }

    #[test]
    fn the_catalogue_and_the_model_test_list_agree() {
        // The catalogue is the source; models.json, which `just model-test` and the model tests fetch, must name the
        // same file, URL, SHA-256 and size.
        let list: serde_json::Value =
            serde_json::from_str(include_str!("../../../../tests/models/models.json")).unwrap();
        let entry = list["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["name"] == VAD_FILE)
            .expect("the VAD model is in models.json");
        assert_eq!(entry["url"], catalogue::VAD_URL);
        assert_eq!(entry["sha256"], catalogue::VAD_SHA256);
        assert_eq!(entry["size"], VAD_SIZE_BYTES);
    }
}
