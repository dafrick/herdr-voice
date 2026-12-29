//! What the real-engine tests share: the models `just model-test` fetched, the service's model test fixtures, and
//! the noises those tests make.

use std::fs::File;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use earful_engine_ipc::message::FileKey;

/// The word `speech.wav` holds, as in the service's model tests: it is LibriVox's preamble, "This is a LibriVox
/// recording. All LibriVox recordings are in the public domain" (tiny hears "Librevox" or "lip-a-box", but always
/// "recording").
pub const FIXTURE_WORD: &str = "recording";

/// The models, `None` (and a note why) when model tests are off.
pub fn models() -> Option<(PathBuf, PathBuf)> {
    if std::env::var_os("EARFUL_MODEL_TEST").is_none_or(|v| v != "1") {
        eprintln!(
            "skipped: set EARFUL_MODEL_TEST=1 and run `just model-test` to run the real-engine worker test"
        );
        return None;
    }
    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .expect("XDG_CACHE_HOME or HOME")
        .join("earful-test-models");
    let model = |name: &str| {
        let path = cache.join(name);
        assert!(
            path.is_file(),
            "{} is missing: `just model-test` fetches it",
            path.display()
        );
        path
    };
    Some((model("ggml-tiny.bin"), model("ggml-silero-v6.2.0.bin")))
}

/// The service's model test fixture `name` (16 kHz mono 16-bit).
pub fn fixture(name: &str) -> Vec<i16> {
    wav(&Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/models/fixtures")
        .join(name))
}

/// A 16 kHz mono 16-bit WAV file's samples.
fn wav(path: &Path) -> Vec<i16> {
    let bytes = std::fs::read(path).unwrap();
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
        if &bytes[at..at + 4] == b"data" {
            return bytes[at + 8..at + 8 + size]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|s| i16::from_le_bytes(*s))
                .collect();
        }
        at += 8 + size + size % 2;
    }
    panic!("no data chunk in {}", path.display());
}

pub fn key(file: &File) -> FileKey {
    let m = file.metadata().unwrap();
    FileKey {
        dev: m.dev(),
        ino: m.ino(),
        size: m.size(),
        ctime: m.ctime(),
        ctime_nsec: m.ctime_nsec(),
        mtime: m.mtime(),
        mtime_nsec: m.mtime_nsec(),
    }
}

/// Samples in [-1, 1], as the engine reads them.
pub fn floats(audio: &[i16]) -> Vec<f32> {
    audio
        .iter()
        .map(|&s| f32::from(s) / f32::from(i16::MAX))
        .collect()
}

/// Samples in [-1, 1] as 16-bit samples, as the service sends them.
pub fn samples(audio: &[f32]) -> Vec<i16> {
    audio
        .iter()
        .map(|&s| (s * f32::from(i16::MAX)).round() as i16)
        .collect()
}

/// White noise of peak `amplitude`, `n` samples: the service's model tests' `hiss`.
pub fn hiss(amplitude: f32, n: usize) -> Vec<f32> {
    let mut seed = 7u32;
    (0..n)
        .map(|_| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0) * amplitude
        })
        .collect()
}

/// Hiss switched on and off every 300 ms: not steady, so it passes the service's energy gate. Without the voice
/// activity model, tiny turns it into "Thank you." (the service's design 18).
pub fn noise_bursts(n: usize) -> Vec<f32> {
    let mut audio = hiss(0.05, n);
    audio
        .iter_mut()
        .enumerate()
        .filter(|(i, _)| (i / 4800) % 2 == 0)
        .for_each(|(_, x)| *x *= 0.02);
    audio
}

/// Key presses over a quiet room: each a sharp click and a rattle of the key's spring (a few ms of decaying
/// 2–4 kHz ringing), 8 to 14 a second, as fast typing.
pub fn typing(n: usize) -> Vec<f32> {
    let mut audio = hiss(0.001, n);
    let mut seed = 11u32;
    let mut at = 800;
    while at + 1600 < n {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let freq = 2000.0 + (seed >> 22) as f32 * 2.0;
        for (i, x) in audio[at..at + 1600].iter_mut().enumerate() {
            let t = i as f32 / 16_000.0;
            *x += 0.4 * (-t / 0.012).exp() * (std::f32::consts::TAU * freq * t).sin();
        }
        at += 1150 + (seed >> 24) as usize * 3; // 72 to about 120 ms apart
    }
    audio
}

/// Three knocks on a door: low thuds that ring for a few hundred ms.
pub fn knocks(n: usize) -> Vec<f32> {
    let mut audio = hiss(0.001, n);
    for k in 0..3 {
        let at = 8000 + k * 4800;
        for (i, x) in audio[at..(at + 8000).min(n)].iter_mut().enumerate() {
            let t = i as f32 / 16_000.0;
            *x += 0.8 * (-t / 0.06).exp() * (std::f32::consts::TAU * 180.0 * t).sin();
        }
    }
    audio
}
