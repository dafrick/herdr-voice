//! Test mode's script (ADR 0021, design 16, task 9.0): where the audio comes from and what each transcription
//! returns, after what delay. The format is part of Earful's published interface (Earful's CONTRIBUTING.md, "Test
//! scripts"), and this file is where it is documented: [`Script`] and the types it uses. Journeys write these files.
//!
//! - `earful serve --test-script <file>` reads one in a build with the `test-mode` feature. A service the CLI starts
//!   for a client reads the one `EARFUL_TEST_SCRIPT` names instead, and so does `earful version`, to report
//!   `earful_version`.
//! - A release build has no test mode: given `--test-script` it exits 2 (a usage error). A script that cannot be
//!   read stops `serve` with exit 1, before it takes the lock.
//! - Unknown fields are refused; relative paths are relative to the script's folder.
//! - The energy gate and the model are skipped, so scripted results do not depend on the audio.
//!
//! ```json
//! {
//!   "version": 1,
//!   "audio": { "source": "wav", "path": "hello.wav", "at_end": "silence" },
//!   "transcripts": [
//!     { "result": "text", "text": "hello world", "delay_ms": 500 },
//!     { "result": "no_speech" },
//!     { "result": "error", "detail": "model crashed", "delay_ms": 100 }
//!   ],
//!   "clipboard": { "to": "file", "path": "clipboard.txt" }
//! }
//! ```

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::{Request, TranscribeError, Transcriber, Transcript};
use crate::audio::{
    AtEnd, AudioSource, FileSource, NoDeviceSource, Pace, ScriptedDevice, ScriptedDevices,
    SilenceSource, SlowSource, UnavailableSource,
};

/// The longest a gate (`until`, `open_until`) holds, so a test that never opens it cannot hang the service.
pub const GATE_MAX: Duration = Duration::from_secs(120);

/// Waits until `file` exists, at most [`GATE_MAX`]; returns false when `cancelled` says to stop first.
pub(crate) fn wait_for_gate(file: &Path, cancelled: impl Fn() -> bool) -> bool {
    let deadline = std::time::Instant::now() + GATE_MAX;
    while !file.exists() && std::time::Instant::now() < deadline {
        if cancelled() {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

/// The script format version this build reads.
pub const SCRIPT_VERSION: u32 = 1;

/// The Earful version a test-mode build reports when the script sets none. It is fixed, not the crate's version,
/// so that what journeys show does not change on every release.
pub const DEFAULT_EARFUL_VERSION: &str = "0.1.0";

/// A test script.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Script {
    /// The format version; must be [`SCRIPT_VERSION`].
    pub version: u32,
    /// The version `earful version` and `hello` report, in place of the crate's; default
    /// [`DEFAULT_EARFUL_VERSION`]. Not the script's format `version`.
    #[serde(default)]
    pub earful_version: Option<String>,
    /// Whether `hello` lists `vulkan` among its `backends`, as an Earful with GPU support does (default false).
    /// The service still runs on the CPU, and `hello`'s `backend` says so.
    #[serde(default)]
    pub gpu_support: bool,
    /// Where the "microphone" audio comes from.
    #[serde(default)]
    pub audio: ScriptAudio,
    /// Several input devices, each a steady tone, in place of `audio` (which must then be left out): dictations
    /// record from the configured device, or from the default with note `device_fallback` when that one is not
    /// listed, and a device test hears each one at its level. An empty list is a machine without an input device.
    #[serde(default)]
    pub devices: Option<Vec<ScriptDevice>>,
    /// How long opening the microphone takes, in milliseconds (default 0): a dictation stays `starting` that long.
    #[serde(default)]
    pub open_delay_ms: u64,
    /// A gate: opening the microphone also waits until this file exists (relative to the script's folder; at most
    /// [`GATE_MAX`]), so a test decides when a dictation leaves `starting`.
    #[serde(default)]
    pub open_until: Option<PathBuf>,
    /// How long after opening the microphone sends its first audio, in milliseconds (default 0), as a Bluetooth
    /// headset switching profile does: a dictation stays `starting` that long. Past 8 s it ends with `error_mic`.
    #[serde(default)]
    pub first_audio_delay_ms: u64,
    /// How long `serve` takes before it listens, in milliseconds (default 0), as on a slow or busy machine.
    #[serde(default)]
    pub start_delay_ms: u64,
    /// The result of each transcription, in order; after the last one, the last repeats. Empty means every
    /// transcription returns no speech.
    #[serde(default)]
    pub transcripts: Vec<ScriptedResult>,
    /// Where the service's clipboard writes: the system clipboard (the default), a file, or nowhere.
    #[serde(default)]
    pub clipboard: ScriptClipboard,
    /// The model catalogue in place of the built-in one, downloaded from a local fixture server
    /// (`http://127.0.0.1:<port>` is allowed). With it, a model counts as installed only when its file is in the
    /// models folder, as without a script; without it, any selected model counts.
    #[serde(default)]
    pub models: Option<Vec<ScriptModel>>,
}

/// One input device of a script's `devices`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptDevice {
    /// Its name, as `devices.list` shows it and the config's `device` takes it.
    pub name: String,
    /// Whether it is the system's default input; without one, the first device is.
    #[serde(default)]
    pub default: bool,
    /// Its steady level, 0 (silence, the default) to 1, on the scale of `event.level`.
    #[serde(default)]
    pub level: f32,
}

/// One model of a script's catalogue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptModel {
    /// The id clients and the config use, such as `base`.
    pub id: String,
    /// Where it is downloaded from.
    pub url: String,
    /// Its SHA-256, 64 lowercase hex digits.
    pub sha256: String,
    /// Its size in bytes.
    pub size_bytes: u64,
    /// Whether it only knows English.
    #[serde(default)]
    pub english_only: bool,
    /// Whether this is the voice activity model, which installs with every Whisper model (at most one).
    #[serde(default)]
    pub vad: bool,
}

/// The clipboard of a test-mode service.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "to", rename_all = "snake_case", deny_unknown_fields)]
pub enum ScriptClipboard {
    /// The desktop's clipboard, as without a script (the default).
    #[default]
    System,
    /// A file that each copy replaces (0600); `path` is relative to the script's folder.
    File {
        /// The file.
        path: PathBuf,
    },
    /// No clipboard: every copy fails, as on a desktop without clipboard access.
    Unavailable,
}

/// The audio a test-mode service records.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "snake_case", deny_unknown_fields)]
pub enum ScriptAudio {
    /// Silence, in real time (the default).
    #[default]
    Silence,
    /// A WAV file, in real time; `path` is relative to the script's folder. Any channel count, rate and integer or
    /// float sample format works.
    Wav {
        /// The WAV file.
        path: PathBuf,
        /// What the microphone does after the file ends: `silence` (default), `stop` (no more audio, which capture
        /// reports as a lost microphone after 1 s) or `lost` (unplugged at once). Both `stop` and `lost` give note
        /// `mic_lost`.
        #[serde(default = "default_at_end")]
        at_end: AtEnd,
        /// The device's name, as `devices.list` and `Session.device` show it (default `file:<path>`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device: Option<String>,
        /// A gate: after the file, silence until this file exists, and only then `at_end` (relative to the script's
        /// folder; at most [`GATE_MAX`]). A journey holds "unplugged" with it until the step that shows it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        until: Option<PathBuf>,
        /// Pauses in the file, each until its gate exists, so the level meter holds still for a screenshot while
        /// the levels before it move; the source creates `<until>.held` when it reaches one. See
        /// [`FileSource::holds`](crate::audio::FileSource::holds).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        holds: Vec<ScriptHold>,
    },
    /// No input device at all: a dictation ends with `error_no_mic`.
    None,
    /// An input device called `device` that cannot be opened: a dictation ends with `error_mic`.
    Unavailable {
        /// The device name.
        device: String,
    },
}

/// A pause in a WAV file (`audio.holds`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptHold {
    /// Where in the file it starts, in milliseconds.
    pub at_ms: u64,
    /// Its gate, relative to the script's folder (at most [`GATE_MAX`]).
    pub until: PathBuf,
}

fn default_at_end() -> AtEnd {
    AtEnd::Silence
}

/// One scripted transcription result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "snake_case", deny_unknown_fields)]
pub enum ScriptedResult {
    /// Recognised text (before the replacement rules).
    Text {
        /// The text.
        text: String,
        /// How long transcription takes, in milliseconds.
        #[serde(default)]
        delay_ms: u64,
        /// A gate: transcription also waits until this file exists (relative to the script's folder; at most
        /// [`GATE_MAX`]), so a test decides when it ends. A cancel cuts the wait short.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        until: Option<PathBuf>,
    },
    /// No speech (outcome `no_speech`).
    NoSpeech {
        /// How long transcription takes, in milliseconds.
        #[serde(default)]
        delay_ms: u64,
    },
    /// A model failure (outcome `error_model`).
    Error {
        /// The failure's description.
        detail: String,
        /// How long transcription takes before it fails, in milliseconds.
        #[serde(default)]
        delay_ms: u64,
    },
}

impl Script {
    /// Parses a script; relative WAV paths are resolved against `base`.
    pub fn parse(json: &str, base: &Path) -> Result<Self, String> {
        let mut script: Script =
            serde_json::from_str(json).map_err(|e| format!("invalid test script: {e}"))?;
        if script.version != SCRIPT_VERSION {
            return Err(format!(
                "unsupported test script version {} (this build reads {SCRIPT_VERSION})",
                script.version
            ));
        }
        if script.earful_version.as_deref() == Some("") {
            return Err("invalid test script: `earful_version` must not be empty".into());
        }
        if let Some(devices) = &script.devices {
            if script.audio != ScriptAudio::Silence {
                return Err("invalid test script: give `devices` or `audio`, not both".into());
            }
            for (i, d) in devices.iter().enumerate() {
                if d.name.is_empty() || devices[..i].iter().any(|o| o.name == d.name) {
                    return Err(format!(
                        "invalid test script: device names must be unique and not empty ({:?})",
                        d.name
                    ));
                }
                if !(0.0..=1.0).contains(&d.level) {
                    return Err(format!(
                        "invalid test script: the level of device {:?} must be from 0 to 1",
                        d.name
                    ));
                }
            }
        }
        if let Some(gate) = &mut script.open_until
            && gate.is_relative()
        {
            *gate = base.join(&*gate);
        }
        for result in &mut script.transcripts {
            if let ScriptedResult::Text {
                until: Some(gate), ..
            } = result
                && gate.is_relative()
            {
                *gate = base.join(&*gate);
            }
        }
        if let ScriptAudio::Wav {
            path, until, holds, ..
        } = &mut script.audio
        {
            if path.is_relative() {
                *path = base.join(&*path);
            }
            for hold in holds.iter_mut().filter(|h| h.until.is_relative()) {
                hold.until = base.join(&hold.until);
            }
            if let Some(gate) = until
                && gate.is_relative()
            {
                *gate = base.join(&*gate);
            }
        }
        if let ScriptClipboard::File { path } = &mut script.clipboard
            && path.is_relative()
        {
            *path = base.join(&*path);
        }
        Ok(script)
    }

    /// The version this script makes the service report.
    pub fn reported_version(&self) -> String {
        self.earful_version
            .clone()
            .unwrap_or_else(|| DEFAULT_EARFUL_VERSION.into())
    }

    /// Reads a script file.
    pub fn load(path: &Path) -> Result<Self, String> {
        let json = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Self::parse(&json, path.parent().unwrap_or(Path::new(".")))
    }

    /// The audio source the script describes, paced in real time like a microphone.
    pub fn audio_source(&self) -> Result<Box<dyn AudioSource>, String> {
        let late = Duration::from_millis(self.first_audio_delay_ms);
        let source: Box<dyn AudioSource> = match &self.devices {
            Some(devices) => Box::new(
                ScriptedDevices::new(
                    devices
                        .iter()
                        .map(|d| ScriptedDevice {
                            name: d.name.clone(),
                            default: d.default,
                            level: d.level,
                        })
                        .collect(),
                )
                .first_audio_after(late),
            ),
            None => self.audio_only(late)?,
        };
        Ok(match (self.open_delay_ms, &self.open_until) {
            (0, None) => source,
            (ms, gate) => {
                Box::new(SlowSource::new(source, Duration::from_millis(ms)).gated(gate.clone()))
            }
        })
    }

    fn audio_only(&self, late: Duration) -> Result<Box<dyn AudioSource>, String> {
        Ok(match &self.audio {
            ScriptAudio::Silence => Box::new(SilenceSource::new().first_audio_after(late)),
            ScriptAudio::Wav {
                path,
                at_end,
                device,
                until,
                holds,
            } => {
                let source = FileSource::from_wav(path)?.holds(
                    holds
                        .iter()
                        .map(|h| (Duration::from_millis(h.at_ms), h.until.clone()))
                        .collect(),
                );
                let source = match device {
                    Some(name) => source.named(name.clone()),
                    None => source,
                };
                Box::new(
                    source
                        .at_end(*at_end)
                        .end_until(until.clone())
                        .pace(Pace::RealTime)
                        .first_audio_after(late),
                )
            }
            ScriptAudio::None => Box::new(NoDeviceSource),
            ScriptAudio::Unavailable { device } => Box::new(UnavailableSource::new(device)),
        })
    }

    /// The script's model catalogue, if it has one: its Whisper models, and its voice activity model if one is
    /// marked `vad`. Files are named `ggml-<id>.bin`.
    pub fn catalogue(&self) -> Result<Option<crate::models::catalogue::Catalogue>, String> {
        use crate::models::catalogue::{Catalogue, Entry};
        let Some(models) = &self.models else {
            return Ok(None);
        };
        let entry = |m: &ScriptModel| Entry {
            id: m.id.clone(),
            file: format!("ggml-{}.bin", m.id),
            url: m.url.clone(),
            sha256: m.sha256.clone(),
            size_bytes: m.size_bytes,
            english_only: m.english_only,
            cpu_only: false,
        };
        let vads: Vec<&ScriptModel> = models.iter().filter(|m| m.vad).collect();
        if vads.len() > 1 {
            return Err("invalid test script: at most one model may be `vad`".into());
        }
        if let Some(m) = models.iter().find(|m| {
            m.sha256.len() != 64
                || !m
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        }) {
            return Err(format!(
                "invalid test script: model {} needs a 64-digit lowercase hex sha256",
                m.id
            ));
        }
        let catalogue = Catalogue::new(models.iter().filter(|m| !m.vad).map(entry).collect());
        Ok(Some(match vads.first() {
            Some(vad) => catalogue.with_vad(entry(vad)),
            None => catalogue,
        }))
    }

    /// The transcriber the script describes.
    pub fn transcriber(&self) -> ScriptedTranscriber {
        ScriptedTranscriber::new(self.transcripts.clone())
    }
}

/// Returns scripted results instead of running a model. Needs no model file.
#[derive(Debug)]
pub struct ScriptedTranscriber {
    results: Vec<ScriptedResult>,
    next: Mutex<usize>,
}

impl ScriptedTranscriber {
    /// A transcriber that returns `results` in order, then the last one again.
    pub fn new(results: Vec<ScriptedResult>) -> Self {
        Self {
            results,
            next: Mutex::new(0),
        }
    }
}

impl Transcriber for ScriptedTranscriber {
    fn preload(&self, _model: &crate::transcribe::CheckedFile) {}

    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError> {
        let result = {
            let mut next = self
                .next
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let r = self.results.get(*next).or(self.results.last()).cloned();
            *next += 1;
            r
        };
        let Some(result) = result else {
            return Ok(Transcript::NoSpeech);
        };
        let mut gate = None;
        let (delay, outcome) = match result {
            ScriptedResult::Text {
                text,
                delay_ms,
                until,
            } => {
                gate = until;
                (delay_ms, Ok(Transcript::Text(text)))
            }
            ScriptedResult::NoSpeech { delay_ms } => (delay_ms, Ok(Transcript::NoSpeech)),
            ScriptedResult::Error { detail, delay_ms } => {
                (delay_ms, Err(TranscribeError::Inference(detail)))
            }
        };
        // Wait out the delay in small steps, so a cancel ends it as it would end real inference.
        let until = std::time::Instant::now() + Duration::from_millis(delay);
        while std::time::Instant::now() < until {
            if request.cancel.is_cancelled() {
                return Err(TranscribeError::Cancelled);
            }
            std::thread::sleep(Duration::from_millis(5).min(until - std::time::Instant::now()));
        }
        if let Some(gate) = gate
            && !wait_for_gate(&gate, || request.cancel.is_cancelled())
        {
            return Err(TranscribeError::Cancelled);
        }
        if request.cancel.is_cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcribe::{CancelToken, Language};
    use std::time::Instant;

    fn request() -> Request {
        Request {
            model: crate::transcribe::CheckedFile::unchecked(""),
            audio: vec![],
            language: Language::Auto,
            vocabulary: vec![],
            vad: crate::transcribe::Vad::Own,
            cancel: CancelToken::new(),
        }
    }

    #[test]
    fn gpu_support_is_what_hello_lists() {
        let parse = |json: &str| Script::parse(json, Path::new("/")).unwrap();
        assert!(!parse(r#"{"version": 1}"#).gpu_support);
        assert!(parse(r#"{"version": 1, "gpu_support": true}"#).gpu_support);
    }

    #[test]
    fn the_reported_version_is_the_scripts_or_a_fixed_default() {
        let parse = |json: &str| Script::parse(json, Path::new("/")).unwrap();
        assert_eq!(parse(r#"{"version": 1}"#).reported_version(), "0.1.0");
        assert_eq!(
            parse(r#"{"version": 1, "earful_version": "9.8.7-rc.2"}"#).reported_version(),
            "9.8.7-rc.2"
        );
        let err = Script::parse(r#"{"version": 1, "earful_version": ""}"#, Path::new("/"));
        assert!(err.unwrap_err().contains("earful_version"));
    }

    #[test]
    fn parses_the_documented_example() {
        let json = r#"{
          "version": 1,
          "audio": { "source": "wav", "path": "hello.wav", "at_end": "lost" },
          "transcripts": [
            { "result": "text", "text": "hello world", "delay_ms": 500 },
            { "result": "no_speech" },
            { "result": "error", "detail": "model crashed", "delay_ms": 100 }
          ]
        }"#;
        let s = Script::parse(json, Path::new("/scripts")).unwrap();
        assert_eq!(
            s.audio,
            ScriptAudio::Wav {
                path: "/scripts/hello.wav".into(),
                at_end: AtEnd::Lost,
                device: None,
                until: None,
                holds: vec![]
            }
        );
        assert_eq!(s.transcripts.len(), 3);
        assert_eq!(s.transcripts[1], ScriptedResult::NoSpeech { delay_ms: 0 });
    }

    #[test]
    fn defaults_and_errors() {
        let s = Script::parse(r#"{"version": 1}"#, Path::new(".")).unwrap();
        assert_eq!(s.audio, ScriptAudio::Silence);
        assert!(s.transcripts.is_empty());
        assert!(
            Script::parse(r#"{"version": 2}"#, Path::new("."))
                .unwrap_err()
                .contains("version 2")
        );
        assert!(Script::parse(r#"{"version": 1, "extra": 1}"#, Path::new(".")).is_err());
        assert!(
            Script::parse(
                r#"{"version": 1, "transcripts": [{"result": "maybe"}]}"#,
                Path::new(".")
            )
            .is_err()
        );
        let abs = Script::parse(
            r#"{"version":1,"audio":{"source":"wav","path":"/a.wav"}}"#,
            Path::new("/x"),
        )
        .unwrap();
        assert_eq!(
            abs.audio,
            ScriptAudio::Wav {
                path: "/a.wav".into(),
                at_end: AtEnd::Silence,
                device: None,
                until: None,
                holds: vec![]
            }
        );
        // The end's gate is relative to the script's folder, as the others are.
        let gated = Script::parse(
            r#"{"version":1,"audio":{"source":"wav","path":"a.wav","at_end":"lost","until":"lost"}}"#,
            Path::new("/x"),
        )
        .unwrap();
        assert_eq!(
            gated.audio,
            ScriptAudio::Wav {
                path: "/x/a.wav".into(),
                at_end: AtEnd::Lost,
                device: None,
                until: Some("/x/lost".into()),
                holds: vec![]
            }
        );
        // Holds: their gates are relative to the script's folder too, and a hold takes nothing else.
        let held = Script::parse(
            r#"{"version":1,"audio":{"source":"wav","path":"a.wav","holds":[{"at_ms":800,"until":"speak-1"}]}}"#,
            Path::new("/x"),
        )
        .unwrap();
        let ScriptAudio::Wav { holds, .. } = held.audio else {
            panic!("not a wav: {:?}", held.audio)
        };
        assert_eq!(
            holds,
            vec![ScriptHold {
                at_ms: 800,
                until: "/x/speak-1".into()
            }]
        );
        assert!(
            Script::parse(
                r#"{"version":1,"audio":{"source":"wav","path":"a.wav","holds":[{"at_ms":1,"until":"a","for":2}]}}"#,
                Path::new("/x"),
            )
            .is_err()
        );
    }

    #[test]
    fn failing_microphones_and_clipboards() {
        let s = Script::parse(
            r#"{"version": 1, "audio": {"source": "none"}, "clipboard": {"to": "file", "path": "clip.txt"}}"#,
            Path::new("/x"),
        )
        .unwrap();
        assert_eq!(s.audio, ScriptAudio::None);
        assert_eq!(
            s.clipboard,
            ScriptClipboard::File {
                path: "/x/clip.txt".into()
            }
        );
        assert!(matches!(
            s.audio_source().unwrap().devices().as_deref(),
            Ok([])
        ));
        let s = Script::parse(
            r#"{"version": 1, "audio": {"source": "unavailable", "device": "USB Mic"}, "clipboard": {"to": "unavailable"}}"#,
            Path::new("."),
        )
        .unwrap();
        assert_eq!(
            s.audio,
            ScriptAudio::Unavailable {
                device: "USB Mic".into()
            }
        );
        assert_eq!(s.clipboard, ScriptClipboard::Unavailable);
        assert_eq!(
            Script::parse(r#"{"version": 1}"#, Path::new("."))
                .unwrap()
                .clipboard,
            ScriptClipboard::System
        );
        assert!(
            Script::parse(
                r#"{"version": 1, "clipboard": {"to": "file"}}"#,
                Path::new(".")
            )
            .is_err()
        );
    }

    #[test]
    fn a_wav_microphone_can_have_a_name() {
        let dir = std::env::temp_dir().join(format!("earful-script-named-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("tone.wav");
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 16_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&wav, spec).unwrap();
        for _ in 0..160 {
            w.write_sample(0i16).unwrap();
        }
        w.finalize().unwrap();
        let s = Script::parse(
            r#"{"version": 1, "audio": {"source": "wav", "path": "tone.wav", "at_end": "lost", "device": "USB Mic"}}"#,
            &dir,
        )
        .unwrap();
        let listed = s.audio_source().unwrap().devices().unwrap();
        assert_eq!(listed[0].name, "USB Mic");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn devices_replace_audio_and_are_checked() {
        let s = Script::parse(
            r#"{"version": 1, "open_delay_ms": 1500, "devices": [
                {"name": "Built-in Microphone", "default": true},
                {"name": "USB Headset", "level": 0.6}
            ]}"#,
            Path::new("."),
        )
        .unwrap();
        assert_eq!(s.open_delay_ms, 1500);
        let listed = s.audio_source().unwrap().devices().unwrap();
        let names: Vec<(&str, bool)> = listed
            .iter()
            .map(|d| (d.name.as_str(), d.default))
            .collect();
        assert_eq!(
            names,
            [("Built-in Microphone", true), ("USB Headset", false)]
        );
        for bad in [
            r#"{"version": 1, "audio": {"source": "none"}, "devices": []}"#,
            r#"{"version": 1, "devices": [{"name": "a"}, {"name": "a"}]}"#,
            r#"{"version": 1, "devices": [{"name": ""}]}"#,
            r#"{"version": 1, "devices": [{"name": "a", "level": 1.5}]}"#,
            r#"{"version": 1, "devices": [{"name": "a", "colour": "red"}]}"#,
        ] {
            assert!(Script::parse(bad, Path::new(".")).is_err(), "{bad}");
        }
        let none = Script::parse(r#"{"version": 1, "devices": []}"#, Path::new(".")).unwrap();
        assert!(matches!(
            none.audio_source().unwrap().devices().as_deref(),
            Ok([])
        ));
    }

    #[test]
    fn results_in_order_then_last_repeats() {
        let t = ScriptedTranscriber::new(vec![
            ScriptedResult::Text {
                text: "one".into(),
                delay_ms: 0,
                until: None,
            },
            ScriptedResult::Error {
                detail: "boom".into(),
                delay_ms: 0,
            },
        ]);
        assert_eq!(t.transcribe(request()), Ok(Transcript::Text("one".into())));
        assert_eq!(
            t.transcribe(request()),
            Err(TranscribeError::Inference("boom".into()))
        );
        assert_eq!(
            t.transcribe(request()),
            Err(TranscribeError::Inference("boom".into()))
        );
        assert_eq!(
            ScriptedTranscriber::new(vec![]).transcribe(request()),
            Ok(Transcript::NoSpeech)
        );
    }

    #[test]
    fn delay_is_honoured() {
        let t = ScriptedTranscriber::new(vec![ScriptedResult::NoSpeech { delay_ms: 120 }]);
        let started = Instant::now();
        assert_eq!(t.transcribe(request()), Ok(Transcript::NoSpeech));
        assert!(started.elapsed() >= Duration::from_millis(120));
    }

    #[test]
    fn a_gate_holds_the_result_until_its_file_exists() {
        let dir = std::env::temp_dir().join(format!("earful-gate-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let s = Script::parse(
            r#"{"version": 1, "open_until": "opened", "transcripts": [{"result": "text", "text": "held", "until": "release"}]}"#,
            &dir,
        )
        .unwrap();
        assert_eq!(s.open_until.as_deref(), Some(dir.join("opened").as_path()));
        let t = std::sync::Arc::new(s.transcriber());
        let worker = std::thread::spawn({
            let t = std::sync::Arc::clone(&t);
            move || t.transcribe(request())
        });
        std::thread::sleep(Duration::from_millis(200));
        assert!(!worker.is_finished(), "held while the gate is shut");
        std::fs::write(dir.join("release"), "").unwrap();
        assert_eq!(worker.join().unwrap(), Ok(Transcript::Text("held".into())));
        // A cancel ends a held transcription.
        std::fs::remove_file(dir.join("release")).unwrap();
        let r = request();
        let token = r.cancel.clone();
        let worker = std::thread::spawn(move || t.transcribe(r));
        std::thread::sleep(Duration::from_millis(50));
        token.cancel();
        assert_eq!(worker.join().unwrap(), Err(TranscribeError::Cancelled));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn cancel_ends_the_delay() {
        let t = std::sync::Arc::new(ScriptedTranscriber::new(vec![ScriptedResult::Text {
            text: "late".into(),
            // Far past the hang ceiling: only the cancel can end it.
            delay_ms: 10 * crate::hang::HANG.as_millis() as u64,
            until: None,
        }]));
        let r = request();
        let token = r.cancel.clone();
        let worker = std::thread::spawn({
            let t = std::sync::Arc::clone(&t);
            move || t.transcribe(r)
        });
        std::thread::sleep(Duration::from_millis(50));
        token.cancel();
        let ended = crate::hang::within("the transcription", move || worker.join().unwrap());
        assert_eq!(ended, Err(TranscribeError::Cancelled));
    }

    #[test]
    fn a_catalogue_needs_lowercase_hex_and_at_most_one_vad() {
        let model = |id: &str, sha: &str, vad: bool| serde_json::json!({"id": id, "url": "http://127.0.0.1:1/x", "sha256": sha, "size_bytes": 3, "vad": vad});
        let ok = "a".repeat(64);
        let parse = |models: serde_json::Value| {
            Script::parse(
                &serde_json::json!({"version": 1, "models": models}).to_string(),
                Path::new("/"),
            )
            .unwrap()
            .catalogue()
        };
        let cat = parse(serde_json::json!([
            model("base", &ok, false),
            model("silero", &ok, true)
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(cat.ids(), ["base"]);
        assert_eq!(cat.vad().unwrap().file, "ggml-silero.bin");
        assert!(
            parse(serde_json::json!([
                model("a", &ok, true),
                model("b", &ok, true)
            ]))
            .is_err()
        );
        assert!(parse(serde_json::json!([model("a", &"A".repeat(64), false)])).is_err());
        let none = Script::parse(r#"{"version": 1}"#, Path::new("/")).unwrap();
        assert!(none.catalogue().unwrap().is_none());
    }
}
