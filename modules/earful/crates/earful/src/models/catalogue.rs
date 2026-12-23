//! The fixed model catalogue (design 6, ADR 0013, ADR 0022): every model Earful may download, with its source,
//! size and SHA-256, compiled in. Nothing outside this list is ever downloaded.
//!
//! Source: the official whisper.cpp GGML conversions on Hugging Face, `ggerganov/whisper.cpp`, pinned to commit
//! [`HF_REVISION`] so a URL always names the same bytes. Sizes and checksums are the Git LFS object ids and sizes
//! that Hugging Face's API reports for that commit
//! (`https://huggingface.co/api/models/ggerganov/whisper.cpp/tree/<commit>`); the `tiny`, `tiny.en`, `base` and
//! `base.en` files were also downloaded and hashed (2026-12-16) and matched, and so was `large-v3-turbo`
//! (2026-12-23). Every entry is the f16 file, none quantised; `large-v3-turbo` has no English-only variant.
//!
//! The catalogue also names the voice activity model the transcriber needs with every Whisper model (design 18):
//! Silero VAD v6.2.0 in whisper.cpp's GGML format, from `ggml-org/whisper-vad` pinned to [`VAD_REVISION`], MIT
//! licence (snakers4/silero-vad), size and SHA-256 from the same API and checked by download. It is not listed by
//! `models.list`; it is installed with the first Whisper model and never removed.

use std::sync::Arc;

/// The `ggerganov/whisper.cpp` commit the URLs are pinned to.
pub const HF_REVISION: &str = "5359861c739e955e79d9a303bcbc70fb988958b1";

/// The `ggml-org/whisper-vad` commit the voice activity model is pinned to.
pub const VAD_REVISION: &str = "9ffd54a1e1ee413ddf265af9913beaf518d1639b";
/// The voice activity model's id in `models.list`.
pub const VAD_ID: &str = "silero-v6.2.0";
/// Its file name in the models folder.
pub const VAD_FILE: &str = "ggml-silero-v6.2.0.bin";
/// Where it is downloaded from.
pub const VAD_URL: &str = "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin";
/// Its SHA-256 (the Git LFS id Hugging Face reports; downloaded and hashed 2026-12-16).
pub const VAD_SHA256: &str = "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987";
/// Its size in bytes.
pub const VAD_SIZE_BYTES: u64 = 885_098;

/// One model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// The id clients and the config use, such as `base` or `base.en`.
    pub id: String,
    /// The file name in the models folder.
    pub file: String,
    /// Where it is downloaded from.
    pub url: String,
    /// Its SHA-256, as 64 lowercase hex digits.
    pub sha256: String,
    /// Its size in bytes.
    pub size_bytes: u64,
    /// Whether it only knows English; multilingual models know every language in `config::LANGUAGES`.
    pub english_only: bool,
    /// Whether it always runs on the CPU, whatever the `backend` setting: the engine's Vulkan path gives wrong
    /// text for large models (add-large-v3-turbo design 4).
    pub cpu_only: bool,
}

/// The models, in the order `models.list` shows them. Cheap to clone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Catalogue {
    entries: Arc<[Entry]>,
    /// The voice activity model installed with every Whisper model, if this catalogue has one.
    vad: Option<Arc<Entry>>,
}

/// `(id, size in bytes, SHA-256, CPU only)` of each built-in model.
const BUILTIN: &[(&str, u64, &str, bool)] = &[
    (
        "tiny",
        77_691_713,
        "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21",
        false,
    ),
    (
        "tiny.en",
        77_704_715,
        "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f",
        false,
    ),
    (
        "base",
        147_951_465,
        "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        false,
    ),
    (
        "base.en",
        147_964_211,
        "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
        false,
    ),
    (
        "small",
        487_601_967,
        "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
        false,
    ),
    (
        "small.en",
        487_614_201,
        "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d",
        false,
    ),
    (
        "medium",
        1_533_763_059,
        "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208",
        false,
    ),
    (
        "medium.en",
        1_533_774_781,
        "cc37e93478338ec7700281a7ac30a10128929eb8f427dda2e865faa8f6da4356",
        false,
    ),
    (
        "large-v3-turbo",
        1_624_555_275,
        "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
        true,
    ),
];

impl Catalogue {
    /// The built-in catalogue.
    pub fn builtin() -> Catalogue {
        let vad = Entry {
            id: VAD_ID.into(),
            file: VAD_FILE.into(),
            url: VAD_URL.into(),
            sha256: VAD_SHA256.into(),
            size_bytes: VAD_SIZE_BYTES,
            english_only: false,
            cpu_only: false,
        };
        Catalogue::new(
            BUILTIN
                .iter()
                .map(|&(id, size_bytes, sha256, cpu_only)| {
                    let file = format!("ggml-{id}.bin");
                    Entry {
                        id: id.into(),
                        url: format!(
                            "https://huggingface.co/ggerganov/whisper.cpp/resolve/{HF_REVISION}/{file}"
                        ),
                        file,
                        sha256: sha256.into(),
                        size_bytes,
                        english_only: id.ends_with(".en"),
                        cpu_only,
                    }
                })
                .collect(),
        )
        .with_vad(vad)
    }

    /// The same catalogue with `vad` as its voice activity model.
    pub fn with_vad(mut self, vad: Entry) -> Catalogue {
        self.vad = Some(Arc::new(vad));
        self
    }

    /// The voice activity model, if any.
    pub fn vad(&self) -> Option<&Entry> {
        self.vad.as_deref()
    }

    /// A catalogue of `entries` (tests use their own, served from a local fixture server).
    pub fn new(entries: Vec<Entry>) -> Catalogue {
        Catalogue {
            entries: entries.into(),
            vad: None,
        }
    }

    /// The model with this id.
    pub fn get(&self, id: &str) -> Option<&Entry> {
        self.entries.iter().find(|e| e.id == id)
    }

    /// Every model.
    pub fn entries(&self) -> &[Entry] {
        &self.entries
    }

    /// Every id, in order.
    pub fn ids(&self) -> Vec<&str> {
        self.entries.iter().map(|e| e.id.as_str()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_builtin_model_is_a_bin_file() {
        // switch-to-transcribe-cpp design 5: no GGUF model comes into the catalogue (a GGUF hparam validation gap
        // found in our audit; upstream report pending).
        let catalogue = Catalogue::builtin();
        let vad = catalogue.vad().unwrap();
        for entry in catalogue.entries().iter().chain([vad]) {
            assert!(entry.file.ends_with(".bin"), "{}: {}", entry.id, entry.file);
            assert!(entry.url.ends_with(".bin"), "{}: {}", entry.id, entry.url);
        }
    }

    #[test]
    fn builtin_lists_every_size_in_both_variants() {
        let catalogue = Catalogue::builtin();
        for size in ["tiny", "base", "small", "medium"] {
            assert!(!catalogue.get(size).unwrap().english_only);
            assert!(catalogue.get(&format!("{size}.en")).unwrap().english_only);
        }
        for entry in catalogue.entries() {
            assert_eq!(entry.sha256.len(), 64, "{}", entry.id);
            assert!(
                entry
                    .sha256
                    .chars()
                    .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
            );
            assert!(
                entry
                    .url
                    .starts_with("https://huggingface.co/ggerganov/whisper.cpp/resolve/")
            );
            assert!(entry.url.ends_with(&entry.file));
            assert!(!entry.file.contains('/'));
        }
        assert_eq!(catalogue.entries().len(), 9);
        let vad = catalogue.vad().unwrap();
        assert!(
            vad.url
                .starts_with("https://huggingface.co/ggml-org/whisper-vad/resolve/")
        );
        assert!(vad.url.ends_with(&vad.file));
        assert!(vad.url.contains(VAD_REVISION));
        assert!(
            catalogue.get(&vad.id).is_none(),
            "the VAD model is not a Whisper model"
        );
    }

    #[test]
    fn builtin_lists_large_v3_turbo_last_and_multilingual() {
        // The f16 file, unquantised like every other entry, from the same pinned commit.
        let catalogue = Catalogue::builtin();
        let turbo = catalogue.entries().last().unwrap();
        assert_eq!(turbo.id, "large-v3-turbo");
        assert_eq!(turbo.file, "ggml-large-v3-turbo.bin");
        assert_eq!(
            turbo.url,
            format!(
                "https://huggingface.co/ggerganov/whisper.cpp/resolve/{HF_REVISION}/ggml-large-v3-turbo.bin"
            )
        );
        assert_eq!(turbo.size_bytes, 1_624_555_275);
        assert_eq!(
            turbo.sha256,
            "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69"
        );
        assert!(!turbo.english_only, "there is no large-v3-turbo.en");
    }

    #[test]
    fn only_large_models_run_on_the_cpu_only() {
        // The engine's Vulkan path gives wrong text for large models (add-large-v3-turbo design 4).
        let catalogue = Catalogue::builtin();
        for entry in catalogue.entries() {
            assert_eq!(
                entry.cpu_only,
                entry.id.starts_with("large"),
                "{}",
                entry.id
            );
        }
        assert!(!catalogue.vad().unwrap().cpu_only);
    }
}
