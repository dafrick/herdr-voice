//! Voice activity detection (design 18): Silero VAD, run by transcribe.cpp's Silero family (ADR 0022), decides
//! whether a recording that passed the energy gate holds speech, and where it starts and ends.
//!
//! The engine gives one speech probability per 32 ms frame; [`speech_span`] turns them into the part of the
//! recording to transcribe, or `None` for no speech. The rule is pure, so it is tested here on synthetic
//! probabilities; `tests/models/` tests it with the real model.

use std::ops::Range;
use std::path::{Path, PathBuf};

use transcribe_cpp::{Backend, Model, ModelOptions, VadOptions, VadSession, VadSessionOptions};

// The model itself (file, URL, SHA-256, size) is the catalogue's companion entry (design 6): Silero VAD v6.2.0,
// MIT, 885 kB, installed into the models folder with every Whisper model.
use crate::models::catalogue::{VAD_FILE, VAD_SIZE_BYTES};

/// Samples per VAD frame: Silero's 512-sample window, 32 ms at 16 kHz.
pub const VAD_FRAME: usize = 512;
/// A frame at or above this probability starts speech (Silero's default).
pub const SPEECH_ON: f32 = 0.5;
/// ... and speech goes on while frames stay at or above this one (Silero's `threshold - 0.15`).
pub const SPEECH_OFF: f32 = 0.35;
/// A stretch of speech must last this many frames (192 ms, a short "yes") to count; shorter ones are clicks.
pub const MIN_SPEECH_FRAMES: usize = 6;
/// Audio kept before the first speech (in samples: 1 s). Whisper needs a lead-in: with less, `tiny` misheard the
/// first words of speech in noise more often.
pub const PAD_BEFORE: usize = 16_000;
/// Audio kept after the last speech, so its trailing sounds are not cut (in samples: 500 ms).
pub const PAD_AFTER: usize = 8_000;

/// The part of a recording of `n_samples` samples to transcribe, from its VAD probabilities (one per
/// [`VAD_FRAME`], the last frame possibly short), or `None` when it holds no speech.
///
/// Speech is a run of frames at or above [`SPEECH_OFF`] that has one frame at or above [`SPEECH_ON`] and lasts at
/// least [`MIN_SPEECH_FRAMES`]. The span reaches from [`PAD_BEFORE`] before the first such run to [`PAD_AFTER`]
/// after the last one; what lies between runs, the pauses between words, is kept.
pub fn speech_span(probs: &[f32], n_samples: usize) -> Option<Range<usize>> {
    let (mut first, mut last) = (None, 0);
    let mut i = 0;
    while i < probs.len() {
        if probs[i] < SPEECH_OFF {
            i += 1;
            continue;
        }
        let (start, mut loud) = (i, false);
        while i < probs.len() && probs[i] >= SPEECH_OFF {
            loud |= probs[i] >= SPEECH_ON;
            i += 1;
        }
        if loud && i - start >= MIN_SPEECH_FRAMES {
            first.get_or_insert(start);
            last = i;
        }
    }
    let from = (first? * VAD_FRAME).saturating_sub(PAD_BEFORE);
    let to = (last * VAD_FRAME + PAD_AFTER).min(n_samples);
    (from < to).then_some(from..to)
}

/// Frames the detector reads at a time (about 30 s). Cancelling is checked between chunks.
const CHUNK_FRAMES: usize = 937;
/// Frames each chunk after the first rereads from the one before (512 ms). The engine starts the model from a fresh
/// state for each chunk; these frames' probabilities are dropped, so the state is warm again at the frames that are
/// kept, and a word across the boundary is not split.
const OVERLAP_FRAMES: usize = 16;

/// How to read `n_samples` samples in chunks of `chunk_frames` frames that overlap by `overlap_frames`: each
/// chunk's sample range and how many of its first probabilities to drop. The kept probabilities are each frame's,
/// once and in order.
fn chunk_plan(
    n_samples: usize,
    chunk_frames: usize,
    overlap_frames: usize,
) -> Vec<(Range<usize>, usize)> {
    debug_assert!(chunk_frames > overlap_frames);
    let total = n_samples.div_ceil(VAD_FRAME);
    let mut plan = Vec::new();
    let mut keep_from = 0;
    while keep_from < total {
        let skip = if plan.is_empty() {
            0
        } else {
            overlap_frames.min(keep_from)
        };
        let read_from = keep_from - skip;
        let read_to = (read_from + chunk_frames).min(total);
        plan.push((
            read_from * VAD_FRAME..(read_to * VAD_FRAME).min(n_samples),
            skip,
        ));
        keep_from = read_to;
    }
    plan
}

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

/// `path` as the engine needs it: UTF-8 without NUL.
fn path_str(path: &Path) -> Result<&str, String> {
    let utf8 = path.to_str().ok_or("the path is not valid UTF-8")?;
    if utf8.contains('\0') {
        return Err("the path contains a NUL byte".into());
    }
    Ok(utf8)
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

/// How the voice activity model is loaded: always on the CPU, and read into memory, never mapped (design 4).
pub(super) fn model_options() -> ModelOptions {
    ModelOptions {
        backend: Backend::Cpu,
        no_mmap: true,
        ..ModelOptions::default()
    }
}

/// A loaded Silero VAD model.
pub struct Detector {
    path: PathBuf,
    session: VadSession,
}

impl Detector {
    /// Loads the model at `path` on the CPU (it is small: about 1 ms per second of audio on one core).
    pub fn load(path: &Path) -> Result<Self, String> {
        Self::load_as(path, path)
    }

    /// Loads the model at `path` from `source`, the open file the transcriber checked (`/proc/self/fd/<n>`).
    pub fn load_as(source: &Path, path: &Path) -> Result<Self, String> {
        const REINSTALL: &str = "install a model again to replace it";
        let utf8 = path_str(source)?;
        match check_file(source) {
            VadFile::Ready => {}
            VadFile::Missing => return Err("the file does not exist".into()),
            VadFile::Damaged(why) => {
                return Err(format!("the VAD model is damaged ({why}); {REINSTALL}"));
            }
        }
        super::quiet_logging();
        let session = Model::load_with(utf8, &model_options())
            .and_then(|m| m.vad_session_with(&VadSessionOptions { n_threads: 1 }))
            .map_err(|e| format!("not a VAD model ({e}); {REINSTALL}"))?;
        Ok(Self {
            path: path.to_owned(),
            session,
        })
    }

    /// The file this model was loaded from.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The part of `audio` (16 kHz mono) that holds speech, as [`speech_span`] decides; `Ok(None)` for no
    /// speech. Stops early with `Err(Cancelled)` when `cancelled` turns true.
    pub fn speech_span(
        &mut self,
        audio: &[f32],
        cancelled: impl Fn() -> bool,
    ) -> Result<Option<Range<usize>>, VadError> {
        let probs = self.probabilities(audio, cancelled)?;
        Ok(speech_span(&probs, audio.len()))
    }

    /// The speech probability of each [`VAD_FRAME`] of `audio`, read in overlapping chunks as
    /// [`speech_span`](Self::speech_span) reads them. Stops early with `Err(Cancelled)` when `cancelled` turns true.
    pub fn probabilities(
        &mut self,
        audio: &[f32],
        cancelled: impl Fn() -> bool,
    ) -> Result<Vec<f32>, VadError> {
        let mut probs = Vec::with_capacity(audio.len().div_ceil(VAD_FRAME));
        for (range, skip) in chunk_plan(audio.len(), CHUNK_FRAMES, OVERLAP_FRAMES) {
            if cancelled() {
                return Err(VadError::Cancelled);
            }
            // Only the probabilities are used; Earful's own rule (`speech_span`) makes the span.
            let result = self
                .session
                .run(&audio[range], &VadOptions::default())
                .map_err(|e| VadError::Failed(e.to_string()))?;
            probs.extend_from_slice(result.probs.get(skip..).unwrap_or_default());
        }
        Ok(probs)
    }
}

/// Why [`Detector::speech_span`] gave no answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VadError {
    /// The request was cancelled.
    Cancelled,
    /// The engine could not run the model.
    Failed(String),
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::catalogue;

    /// Probabilities from a pattern: one character per frame, `0`–`9` meaning 0.0–0.9 and `X` 1.0.
    fn probs(pattern: &str) -> Vec<f32> {
        pattern
            .chars()
            .map(|c| match c {
                'X' => 1.0,
                d => d.to_digit(10).unwrap() as f32 / 10.0,
            })
            .collect()
    }

    fn span(pattern: &str) -> Option<Range<usize>> {
        let p = probs(pattern);
        speech_span(&p, p.len() * VAD_FRAME)
    }

    #[test]
    fn no_frames_or_quiet_frames_are_no_speech() {
        assert_eq!(speech_span(&[], 0), None);
        assert_eq!(span("0000000000"), None);
        // Noise that worries the detector but never reaches the start threshold (hiss, hum, typing).
        assert_eq!(span("0123432101234321034443"), None);
    }

    #[test]
    fn short_blips_are_no_speech() {
        // A knock or a click: confident, but shorter than a syllable.
        assert_eq!(span("00000XXXXX00000"), None);
        assert_eq!(span("00X00X00X00X00XX0XXX0"), None);
    }

    #[test]
    fn a_word_is_speech_with_padding() {
        // Six frames from frame 50: 192 ms, a short "yes".
        let p = probs(&format!("{}XXXXXX{}", "0".repeat(50), "0".repeat(30)));
        let n = p.len() * VAD_FRAME;
        assert_eq!(
            speech_span(&p, n),
            Some(50 * VAD_FRAME - PAD_BEFORE..56 * VAD_FRAME + PAD_AFTER)
        );
    }

    #[test]
    fn speech_continues_through_the_lower_threshold() {
        // One loud frame starts it; frames at 0.4 carry it to six frames long.
        assert_eq!(
            span(&format!("{}44X444{}", "0".repeat(40), "0".repeat(20))),
            Some(40 * VAD_FRAME - PAD_BEFORE..46 * VAD_FRAME + PAD_AFTER)
        );
        // Without a frame at 0.5 the same run is not speech.
        assert_eq!(
            span(&format!("{}444444444{}", "0".repeat(10), "0".repeat(20))),
            None
        );
    }

    #[test]
    fn the_span_covers_every_word_and_the_pauses_between() {
        let pattern = format!(
            "{}XXXXXXXX{}XXXXXXX{}XX{}",
            "0".repeat(40),
            "0".repeat(25),
            "0".repeat(30),
            "0".repeat(40)
        );
        // Words at frames 40..48 and 73..80; the two-frame blip at 110 is not speech and is cut away.
        assert_eq!(
            span(&pattern),
            Some(40 * VAD_FRAME - PAD_BEFORE..80 * VAD_FRAME + PAD_AFTER)
        );
    }

    #[test]
    fn padding_stops_at_the_recording_edges() {
        assert_eq!(span("XXXXXXXX"), Some(0..8 * VAD_FRAME));
        // The last frame may be short: the span never passes the last sample.
        let p = probs("00XXXXXXXX");
        assert_eq!(
            speech_span(&p, 9 * VAD_FRAME + 100),
            Some(0..9 * VAD_FRAME + 100)
        );
    }

    #[test]
    fn chunks_overlap_and_keep_each_frame_once() {
        for n in [
            0,
            1,
            VAD_FRAME,
            VAD_FRAME * 10,
            VAD_FRAME * 10 + 7,
            VAD_FRAME * 11,
            VAD_FRAME * 25 + 300,
            VAD_FRAME * 100,
        ] {
            let plan = chunk_plan(n, 10, 3);
            let mut next = 0; // the next frame to keep
            for (i, (range, skip)) in plan.iter().enumerate() {
                assert_eq!(range.start % VAD_FRAME, 0, "{n}: whole frames");
                assert!(range.len() <= 10 * VAD_FRAME, "{n}: chunk too long");
                assert!(!range.is_empty(), "{n}: empty chunk");
                // The first chunk keeps everything; later ones reread 3 frames, or what there is.
                assert_eq!(*skip, if i == 0 { 0 } else { 3 }, "{n}: skip");
                assert_eq!(
                    range.start / VAD_FRAME + skip,
                    next,
                    "{n}: kept frames follow on"
                );
                next = range.end.div_ceil(VAD_FRAME);
            }
            assert_eq!(next, n.div_ceil(VAD_FRAME), "{n}: every frame kept");
            assert_eq!(plan.last().map_or(0, |(r, _)| r.end), n, "{n}: to the end");
        }
        // Real sizes: a 5-minute recording reads 11 chunks.
        assert_eq!(
            chunk_plan(16_000 * 300, CHUNK_FRAMES, OVERLAP_FRAMES).len(),
            11
        );
    }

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
        // Right size but not a model: the size check passes, loading it fails and says what to do.
        std::fs::write(&path, vec![0u8; VAD_SIZE_BYTES as usize]).unwrap();
        assert_eq!(check_file(&path), VadFile::Ready);
        let err = Detector::load(&path).err().unwrap();
        assert!(err.contains("install"), "{err}");
        assert_eq!(
            model_path(Path::new("/m/ggml-base.bin")),
            Path::new("/m").join(VAD_FILE)
        );
    }

    #[test]
    fn damaged_files_and_bad_paths_say_what_is_wrong() {
        let (_dir, path) = temp("short");
        std::fs::write(&path, [0u8; 10]).unwrap();
        let err = Detector::load(&path).err().unwrap();
        assert!(err.contains("10 bytes") && err.contains("install"), "{err}");
        let err = Detector::load(Path::new("/nonexistent/vad.bin"))
            .err()
            .unwrap();
        assert!(err.contains("does not exist"), "{err}");
    }

    #[test]
    fn path_problems_are_named() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        assert_eq!(
            path_str(Path::new(OsStr::from_bytes(b"/m/a\0b"))),
            Err("the path contains a NUL byte".into())
        );
        assert_eq!(
            path_str(Path::new(OsStr::from_bytes(b"/m/\xff"))),
            Err("the path is not valid UTF-8".into())
        );
        assert_eq!(path_str(Path::new("/m/v.bin")), Ok("/m/v.bin"));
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
