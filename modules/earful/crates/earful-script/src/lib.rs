//! Test mode's script (ADR 0021; `add-voice-dictation` design 16): where the audio comes from and what each transcription
//! returns, after what delay. The format is part of Earful's published interface (Earful's CONTRIBUTING.md, "Test
//! scripts"), and this crate is where it is documented: [`Script`] and the types it uses. Journeys write these files. The
//! service's test mode and the test-mode engine worker both read it (`isolate-speech-engine` design 1, 12).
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
#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[cfg(test)]
mod tests;

/// The longest a gate (`until`, `open_until`) holds, so a test that never opens it cannot hang the service.
pub const GATE_MAX: Duration = Duration::from_secs(120);

/// Waits until `file` exists, at most [`GATE_MAX`]; returns false when `cancelled` says to stop first.
pub fn wait_for_gate(file: &Path, cancelled: impl Fn() -> bool) -> bool {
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
    /// transcription returns no speech. The order is kept by the worker process, so a worker started again after a
    /// crash or a kill begins at the first result again.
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
    /// What the test-mode speech engine worker does wrong, and when (isolate-speech-engine design 12), so the
    /// service's tests can see a crash, a hang, a broken reply or a slow start. The service itself ignores it.
    #[serde(default)]
    pub worker: ScriptWorker,
    /// The GPU worker of a test-mode service, when there is one: a worker started with `--test-gpu` plays it
    /// instead of `worker`, which then plays the CPU one (isolate-speech-engine task 4.8). Give it `devices`, so
    /// its `ready` passes the probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu_worker: Option<ScriptWorker>,
}

/// The test-mode worker's cues (`worker`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptWorker {
    /// A gate: the worker sends `ready` only once this file exists (relative to the script's folder), a slow start
    /// on cue. It gives up after [`GATE_MAX`] and starts anyway, so it is never an endless start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_until: Option<PathBuf>,
    /// Its faults, each at its step, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub faults: Vec<WorkerFault>,
    /// The devices its `ready` lists, as a Vulkan worker's would, so the service's tests can play a GPU worker; a
    /// load onto one answers `vulkan`. None by default, as a CPU worker's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<ScriptGpu>,
}

/// One device of [`ScriptWorker::devices`], as `ready` carries it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptGpu {
    pub kind: String,
    pub name: String,
    pub description: String,
}

/// One fault of the test-mode worker. It writes `earful-transcribe: test fault: <fault> at <step>` to stderr first,
/// so a test knows it was reached.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerFault {
    /// When.
    pub at: WorkerStep,
    /// What.
    pub fault: Fault,
    /// Skipped once this file exists (relative to the script's folder), so a test lets the next worker through
    /// after the first one failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unless: Option<PathBuf>,
}

/// Where a worker fault happens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerStep {
    /// Once confined, before `ready`.
    Start,
    /// At each `load`, before the answer.
    Load,
    /// At each transcription, before its result.
    Run,
    /// At a `shutdown` while no job runs, before it exits (`hang` there ignores it).
    Shutdown,
}

/// What a worker fault does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Fault {
    /// A crash: `abort()`, so `SIGABRT`.
    Abort,
    /// Never goes on, and answers nothing, not even a cancel or `shutdown`.
    Hang,
    /// Exits with status 0 there, without a word.
    Exit,
    /// A reply frame whose body is not a message; then goes on.
    MalformedReply,
    /// A reply frame header longer than a reply may be; then goes on.
    OversizedReply,
    /// 4 MiB of text on stderr; then goes on.
    StderrFlood,
    /// Terminal escape sequences and control characters on stderr, C1 controls both as UTF-8 and as raw bytes
    /// that are not UTF-8, and a NUL; then goes on.
    StderrEscapes,
    /// A line on stderr with the word `marmalade`, as a worker that printed the transcript would; then goes on.
    /// The service's log file must not keep it (add-service-log design 2).
    StderrSecret,
    /// A reply whose `type` is the word `marmalade`, as a worker that sent the transcript there would; the worker
    /// is then refused. The service's log file must not keep it (add-service-log design 2, #254 review).
    SecretTypeReply,
    /// A reply with an unknown field named `marmalade`; the worker is then refused, and the log keeps no word of it.
    SecretFieldReply,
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
    /// Every copy panics with the text in its message, as a broken clipboard backend might: what the person said
    /// must still stay out of the log (add-service-log design 2).
    Panics,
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
        /// the service's `FileSource::holds`.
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
        /// The text. It may hold line breaks (the worker sends a line a piece); the service refuses any other
        /// control character in a reply, as from any worker.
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
        for worker in std::iter::once(&mut script.worker).chain(script.gpu_worker.as_mut()) {
            for gate in worker
                .start_until
                .iter_mut()
                .chain(worker.faults.iter_mut().filter_map(|f| f.unless.as_mut()))
                .filter(|gate| gate.is_relative())
            {
                *gate = base.join(&*gate);
            }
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
}

/// What a WAV microphone does after the last sample (`audio.at_end`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AtEnd {
    /// Keep delivering silence in real time, as a microphone in a quiet room does.
    Silence,
    /// Deliver nothing more, as a device that goes quiet without an error; capture reports it lost after its
    /// stall time.
    Stop,
    /// Report the device as lost, as an unplugged microphone does (note `mic_lost`).
    Lost,
}
