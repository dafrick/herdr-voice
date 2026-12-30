//! The control messages and replies (design 5, 6): JSON objects tagged by `type`, read with unknown fields refused.
//! [`ToWorker::parse`] and [`FromWorker::parse`] check each field's own limits; whether a reply fits what the
//! service sent is [`crate::Checker`]'s job.
//!
//! Memory is bounded by the frame, not by these limits: serde builds a message before its counts and lengths are
//! checked, and a frame holds at most 1 MiB ([`crate::frame::MAX_REPLY`]), so a message costs a small multiple of
//! that at most.

use serde::{Deserialize, Serialize};

use crate::MessageError;

/// The IPC version in `ready`. Worker and service come from one release, so a different one is a broken install.
pub const IPC_VERSION: u32 = 2;

/// The longest language code.
pub const MAX_LANGUAGE: usize = 16;
/// The longest initial or carry-over prompt, in bytes.
pub const MAX_PROMPT: usize = 4096;
/// The longest error message in a reply, in bytes.
pub const MAX_MESSAGE: usize = 1024;
/// The longest version string, device name or description, in bytes.
pub const MAX_NAME: usize = 256;
/// The most devices `ready` may list.
pub const MAX_DEVICES: usize = 16;
/// The most inference threads a load may ask for.
pub const MAX_THREADS: u32 = 256;
/// The most entries in `ready`'s list of what is confined.
pub const MAX_CONFINED: usize = 16;
/// The most CPU features `ready` may name.
pub const MAX_CPU_FEATURES: usize = 32;
/// The longest CPU feature name, in bytes.
pub const MAX_FEATURE: usize = 32;
/// The highest Landlock ABI a worker may report.
pub const MAX_LANDLOCK_ABI: u32 = 64;

/// Which model a load is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Whisper,
    Vad,
}

/// A model file's identity, as the service took it from the open file (`file_id_of`): device, inode, size, change
/// and modification time. The worker's cache is keyed by it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileKey {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub ctime: i64,
    pub ctime_nsec: i64,
    pub mtime: i64,
    pub mtime_nsec: i64,
}

/// How a job is fed (design 6). Only `whole` exists now; the worker answers any other with `failed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// The whole recording, then `finish`: one closed segment.
    Whole,
    /// A mode this build does not know.
    #[serde(other)]
    Unknown,
}

/// Load a model from the open file that comes with this frame, onto `device` (an index into `ready`'s devices) or
/// the CPU. The same key as the loaded model costs nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Load {
    pub role: Role,
    pub file: FileKey,
    pub device: Option<u32>,
    pub threads: u32,
}

/// A new job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Begin {
    pub job: u64,
    pub mode: Mode,
    /// Whisper's language code; `None` detects it.
    pub language: Option<String>,
    pub prompt: Option<String>,
    /// Whether the voice activity model finds the speech span first.
    pub vad: bool,
}

/// The audio up to and including frame `seq` is one closed segment (design 6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cut {
    pub job: u64,
    pub seq: u32,
    /// The carry-over prompt for the next segment (`add-chunked-transcription`).
    pub prompt: Option<String>,
}

/// A control message from the service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ToWorker {
    Load(Load),
    Begin(Begin),
    Cut(Cut),
    /// No more audio: what is not cut yet is the last closed segment.
    Finish {
        job: u64,
    },
    /// Stop this job at the engine's next step.
    Cancel {
        job: u64,
    },
    /// Release the models and exit. A struct variant, so an unknown field is refused (serde ignores fields on a
    /// unit variant of a tagged enum).
    Shutdown {},
}

impl ToWorker {
    /// What the frame is charged against the audio caps ([`MAX_JOB_SAMPLES`](crate::audio::MAX_JOB_SAMPLES),
    /// [`MAX_HELD_SAMPLES`](crate::audio::MAX_HELD_SAMPLES)): [`CONTROL_CHARGE`](crate::audio::CONTROL_CHARGE) and
    /// the bytes of its strings. A `begin` is charged for its job's `finish` and `cancel` too, so that a job at its
    /// cap can still end. `load` is counted instead ([`MAX_LOADS_WAITING`](crate::audio::MAX_LOADS_WAITING)), and
    /// `shutdown` ends the worker.
    pub fn charge(&self) -> u64 {
        use crate::audio::CONTROL_CHARGE;
        let bytes = |s: &Option<String>| s.as_ref().map_or(0, |s| s.len() as u64);
        match self {
            ToWorker::Begin(b) => 3 * CONTROL_CHARGE + bytes(&b.prompt) + bytes(&b.language),
            ToWorker::Cut(c) => CONTROL_CHARGE + bytes(&c.prompt),
            ToWorker::Finish { .. } | ToWorker::Cancel { .. } => CONTROL_CHARGE,
            ToWorker::Load(_) | ToWorker::Shutdown {} => 0,
        }
    }
}

/// A device the GPU worker found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Device {
    /// The engine's device kind (`vulkan`, `cpu`, ...).
    pub kind: String,
    pub name: String,
    pub description: String,
}

/// What the worker confined (design 4, 17): a list, so another OS fills in its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Confined {
    /// No descriptor but its channel and the standard ones.
    Descriptors,
    /// No new privileges.
    Privileges,
    /// No core dump and not dumpable.
    Dumps,
    /// The system call filter (sockets, keyring, programs, other processes).
    Syscalls,
    /// The write filter: no file opened for writing, created, renamed or removed.
    Writes,
    /// File reads limited to the models folder (and the GPU driver's files).
    Reads,
    /// TCP bind and connect denied by the kernel.
    Network,
    /// Signals and abstract sockets limited to the sandbox.
    Scope,
}

/// The sandbox the worker achieved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sandbox {
    pub confined: Vec<Confined>,
    /// The Landlock ABI applied, or `None` (also when the worker had more than one thread).
    pub landlock_abi: Option<u32>,
}

/// Started and confined.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ready {
    /// Earful's version.
    pub version: String,
    pub ipc: u32,
    pub devices: Vec<Device>,
    /// The CPU features its ggml was built for, as ggml names them (`AVX2`, `NEON`; design 13).
    pub cpu_features: Vec<String>,
    pub sandbox: Sandbox,
}

/// Where a model runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Backend {
    Cpu,
    Vulkan,
}

/// A model loaded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Loaded {
    pub role: Role,
    pub file: FileKey,
    pub backend: Backend,
    /// Whether the Whisper model knows more than one language (always false for the voice activity model).
    pub multilingual: bool,
}

/// A span of the job's audio, in samples from its first sample, end exclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Span {
    pub start: u64,
    pub end: u64,
}

/// One of Whisper's segments, its times in samples from the job's first sample. The worker clamps them to the
/// closed segment's audio; the service refuses any outside it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Piece {
    pub text: String,
    pub start: u64,
    pub end: u64,
}

/// One closed segment's result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Segment {
    pub job: u64,
    /// The closed segment's last audio frame.
    pub seq: u32,
    /// The speech the voice activity model found (the whole segment without it).
    pub span: Span,
    pub pieces: Vec<Piece>,
}

/// The counters tests read (test and perf builds).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stats {
    pub loads: u64,
    pub vad_loads: u64,
    pub inferences: u64,
    pub aborts: u64,
}

/// A reply from the worker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum FromWorker {
    Ready(Ready),
    Loaded(Loaded),
    LoadFailed {
        role: Role,
        file: FileKey,
        message: String,
    },
    Segment(Segment),
    NoSpeech {
        job: u64,
        seq: u32,
    },
    Done {
        job: u64,
    },
    Failed {
        job: u64,
        message: String,
    },
    Cancelled {
        job: u64,
    },
    Stats(Stats),
}

fn json<T: for<'de> Deserialize<'de>>(body: &[u8]) -> Result<T, MessageError> {
    let text = std::str::from_utf8(body).map_err(|_| MessageError::NotUtf8)?;
    serde_json::from_str(text).map_err(|e| MessageError::Malformed(unquoted(&e)))
}

/// What was wrong with a message, by kind and place only: serde's own words quote the value it refused (an unknown
/// `type`, a field's name, a string), which from a worker could be the transcript, and the service logs this
/// (add-service-log design 2, #254 review).
fn unquoted(e: &serde_json::Error) -> String {
    use serde_json::error::Category;
    let kind = match e.classify() {
        Category::Io => "an unreadable message",
        Category::Syntax => "not JSON",
        Category::Data => "not a known message, or a field missing, unknown or of the wrong type",
        Category::Eof => "JSON that ends too early",
    };
    // Line 0: serde knows no place (a tagged message is read whole before its fields).
    match e.line() {
        0 => kind.to_owned(),
        line => format!("{kind} at line {line} column {}", e.column()),
    }
}

fn at_most(value: &str, max: usize, what: &'static str) -> Result<(), MessageError> {
    if value.len() > max {
        return Err(MessageError::TooLong(what));
    }
    Ok(())
}

/// [`at_most`], and no control character: the service logs or shows these strings.
/// Characters that change how a terminal or a log viewer shows the text around them, besides the control characters:
/// the line and paragraph separators and the bidirectional formatting marks.
fn reorders(c: char) -> bool {
    matches!(c, '\u{2028}' | '\u{2029}' | '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

fn plain(value: &str, max: usize, what: &'static str) -> Result<(), MessageError> {
    at_most(value, max, what)?;
    if value.chars().any(|c| c.is_control() || reorders(c)) {
        return Err(MessageError::ControlCharacter(what));
    }
    Ok(())
}

impl ToWorker {
    /// The message in a control frame's `body`.
    pub fn parse(body: &[u8]) -> Result<ToWorker, MessageError> {
        let message: ToWorker = json(body)?;
        match &message {
            ToWorker::Load(load) => {
                if load.threads == 0 || load.threads > MAX_THREADS {
                    return Err(MessageError::Malformed(format!("{} threads", load.threads)));
                }
            }
            ToWorker::Begin(begin) => {
                at_most(
                    begin.language.as_deref().unwrap_or(""),
                    MAX_LANGUAGE,
                    "language",
                )?;
                at_most(begin.prompt.as_deref().unwrap_or(""), MAX_PROMPT, "prompt")?;
            }
            ToWorker::Cut(cut) => {
                at_most(cut.prompt.as_deref().unwrap_or(""), MAX_PROMPT, "prompt")?
            }
            ToWorker::Finish { .. } | ToWorker::Cancel { .. } | ToWorker::Shutdown {} => {}
        }
        Ok(message)
    }

    /// The message as a control frame's body.
    pub fn to_body(&self) -> Vec<u8> {
        // Serialising these types cannot fail: no maps with non-string keys, no foreign `Serialize`.
        serde_json::to_vec(self).unwrap_or_default()
    }
}

/// What a `ready` of every protocol version holds, read on its own before the rest: a worker of another version
/// may send fields this one does not know or lack fields it needs.
#[derive(Deserialize)]
struct Identity {
    #[serde(rename = "type")]
    kind: String,
    version: String,
    ipc: u32,
}

impl FromWorker {
    /// The version and protocol version a reply frame's `body` names, if it is a `ready` that names them, within
    /// their bounds, whatever else it holds.
    pub fn ready_identity(body: &[u8]) -> Option<(String, u32)> {
        let id: Identity = json(body).ok()?;
        (id.kind == "ready" && plain(&id.version, MAX_NAME, "version").is_ok())
            .then_some((id.version, id.ipc))
    }

    /// The reply in a reply frame's `body`, each field within its own limit.
    pub fn parse(body: &[u8]) -> Result<FromWorker, MessageError> {
        let reply: FromWorker = json(body)?;
        match &reply {
            FromWorker::Ready(ready) => {
                plain(&ready.version, MAX_NAME, "version")?;
                if ready.devices.len() > MAX_DEVICES {
                    return Err(MessageError::TooLong("devices"));
                }
                if ready.cpu_features.len() > MAX_CPU_FEATURES {
                    return Err(MessageError::TooLong("cpu_features"));
                }
                for f in &ready.cpu_features {
                    plain(f, MAX_FEATURE, "cpu feature")?;
                }
                for d in &ready.devices {
                    plain(&d.kind, MAX_NAME, "device kind")?;
                    plain(&d.name, MAX_NAME, "device name")?;
                    plain(&d.description, MAX_NAME, "device description")?;
                }
                let confined = &ready.sandbox.confined;
                if confined.len() > MAX_CONFINED {
                    return Err(MessageError::TooLong("confined"));
                }
                if confined
                    .iter()
                    .enumerate()
                    .any(|(i, c)| confined[..i].contains(c))
                {
                    return Err(MessageError::Malformed("a confinement listed twice".into()));
                }
                if ready
                    .sandbox
                    .landlock_abi
                    .is_some_and(|abi| abi == 0 || abi > MAX_LANDLOCK_ABI)
                {
                    return Err(MessageError::Malformed(
                        "a Landlock ABI out of range".into(),
                    ));
                }
            }
            FromWorker::LoadFailed { message, .. } | FromWorker::Failed { message, .. } => {
                plain(message, MAX_MESSAGE, "message")?;
            }
            _ => {}
        }
        Ok(reply)
    }

    /// The reply as a reply frame's body.
    pub fn to_body(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn key() -> FileKey {
        FileKey {
            dev: 1,
            ino: 2,
            size: 3,
            ctime: 4,
            ctime_nsec: 5,
            mtime: 6,
            mtime_nsec: 7,
        }
    }

    #[test]
    fn every_control_message_round_trips() {
        let messages = [
            ToWorker::Load(Load {
                role: Role::Whisper,
                file: key(),
                device: Some(0),
                threads: 4,
            }),
            ToWorker::Begin(Begin {
                job: 1,
                mode: Mode::Whole,
                language: Some("en".into()),
                prompt: Some("herdr".into()),
                vad: true,
            }),
            ToWorker::Cut(Cut {
                job: 1,
                seq: 3,
                prompt: None,
            }),
            ToWorker::Finish { job: 1 },
            ToWorker::Cancel { job: 1 },
            ToWorker::Shutdown {},
        ];
        for m in messages {
            assert_eq!(ToWorker::parse(&m.to_body()).unwrap(), m);
        }
    }

    #[test]
    fn every_reply_round_trips() {
        let replies = [
            FromWorker::Ready(Ready {
                version: "0.1.1".into(),
                ipc: IPC_VERSION,
                devices: vec![Device {
                    kind: "vulkan".into(),
                    name: "Vulkan0".into(),
                    description: "GPU".into(),
                }],
                cpu_features: vec!["AVX2".into(), "FMA".into()],
                sandbox: Sandbox {
                    confined: vec![Confined::Syscalls, Confined::Reads],
                    landlock_abi: Some(6),
                },
            }),
            FromWorker::Loaded(Loaded {
                role: Role::Vad,
                file: key(),
                backend: Backend::Cpu,
                multilingual: false,
            }),
            FromWorker::LoadFailed {
                role: Role::Whisper,
                file: key(),
                message: "bad".into(),
            },
            FromWorker::Segment(Segment {
                job: 1,
                seq: 0,
                span: Span {
                    start: 0,
                    end: 16_000,
                },
                pieces: vec![Piece {
                    text: " Hello.".into(),
                    start: 0,
                    end: 8_000,
                }],
            }),
            FromWorker::NoSpeech { job: 1, seq: 0 },
            FromWorker::Done { job: 1 },
            FromWorker::Failed {
                job: 1,
                message: "x".into(),
            },
            FromWorker::Cancelled { job: 1 },
            FromWorker::Stats(Stats {
                loads: 1,
                vad_loads: 1,
                inferences: 2,
                aborts: 0,
            }),
        ];
        for r in replies {
            assert_eq!(FromWorker::parse(&r.to_body()).unwrap(), r);
        }
    }

    #[test]
    fn the_wire_names_are_snake_case_with_a_type_tag() {
        assert_eq!(
            String::from_utf8(ToWorker::Finish { job: 2 }.to_body()).unwrap(),
            r#"{"type":"finish","job":2}"#
        );
        assert_eq!(
            String::from_utf8(FromWorker::NoSpeech { job: 2, seq: 1 }.to_body()).unwrap(),
            r#"{"type":"no_speech","job":2,"seq":1}"#
        );
    }

    #[test]
    fn unknown_fields_and_types_are_refused() {
        for body in [
            r#"{"type":"finish","job":1,"extra":true}"#,
            r#"{"type":"shutdown","now":true}"#,
            r#"{"type":"load","role":"whisper","file":{"dev":1,"ino":2,"size":3,"ctime":4,"ctime_nsec":5,"mtime":6,"mtime_nsec":7,"path":"/x"},"device":null,"threads":2}"#,
            r#"{"type":"explode"}"#,
            r#"{"job":1}"#,
            r#"[]"#,
        ] {
            assert!(
                matches!(
                    ToWorker::parse(body.as_bytes()),
                    Err(MessageError::Malformed(_))
                ),
                "{body}"
            );
        }
        for body in [
            r#"{"type":"done","job":1,"text":"leak"}"#,
            r#"{"type":"segment","job":1,"seq":0,"span":{"start":0,"end":1,"x":0},"pieces":[]}"#,
            r#"{"type":"cancelled","job":-1}"#,
        ] {
            assert!(
                matches!(
                    FromWorker::parse(body.as_bytes()),
                    Err(MessageError::Malformed(_))
                ),
                "{body}"
            );
        }
    }

    fn ready_with(confined: Vec<Confined>, landlock_abi: Option<u32>) -> Vec<u8> {
        FromWorker::Ready(Ready {
            version: "0.1.1".into(),
            ipc: IPC_VERSION,
            devices: vec![],
            cpu_features: vec![],
            sandbox: Sandbox {
                confined,
                landlock_abi,
            },
        })
        .to_body()
    }

    #[test]
    fn ready_names_the_cpu_features_its_build_was_built_for_within_bounds() {
        // design 13: the service tells its builds apart by them, never by a file name alone.
        let with = |features: Vec<String>| {
            FromWorker::Ready(Ready {
                version: "0.1.1".into(),
                ipc: IPC_VERSION,
                devices: vec![],
                cpu_features: features,
                sandbox: Sandbox {
                    confined: vec![],
                    landlock_abi: None,
                },
            })
            .to_body()
        };
        assert!(FromWorker::parse(&with(vec!["AVX2".into(); 1])).is_ok());
        let many = (0..=MAX_CPU_FEATURES).map(|i| format!("F{i}")).collect();
        assert!(matches!(
            FromWorker::parse(&with(many)),
            Err(MessageError::TooLong("cpu_features"))
        ));
        assert!(matches!(
            FromWorker::parse(&with(vec!["A".repeat(MAX_FEATURE + 1)])),
            Err(MessageError::TooLong(_))
        ));
        assert!(FromWorker::parse(&with(vec!["AVX\n2".into()])).is_err());
        // An older worker without the field is not this release's: it is refused.
        assert!(FromWorker::parse(
            br#"{"type":"ready","version":"0.1.1","ipc":1,"devices":[],"sandbox":{"confined":[],"landlock_abi":null}}"#
        )
        .is_err());
    }

    #[test]
    fn the_sandbox_report_is_bounded() {
        assert!(
            FromWorker::parse(&ready_with(
                vec![Confined::Reads, Confined::Writes],
                Some(MAX_LANDLOCK_ABI)
            ))
            .is_ok()
        );
        assert!(matches!(
            FromWorker::parse(&ready_with(vec![Confined::Reads, Confined::Reads], None)),
            Err(MessageError::Malformed(_))
        ));
        assert!(matches!(
            FromWorker::parse(&ready_with(vec![Confined::Reads; MAX_CONFINED + 1], None)),
            Err(MessageError::TooLong("confined"))
        ));
        for abi in [0, MAX_LANDLOCK_ABI + 1] {
            assert!(matches!(
                FromWorker::parse(&ready_with(vec![], Some(abi))),
                Err(MessageError::Malformed(_))
            ));
        }
    }

    #[test]
    fn control_characters_are_refused_in_every_string_the_service_shows() {
        let replies = [
            FromWorker::Failed {
                job: 1,
                message: "a\u{1b}[31m".into(),
            },
            FromWorker::LoadFailed {
                role: Role::Vad,
                file: key(),
                message: "line\nbreak".into(),
            },
        ];
        for r in replies {
            assert!(matches!(
                FromWorker::parse(&r.to_body()),
                Err(MessageError::ControlCharacter("message"))
            ));
        }
        let ready = |version: &str, name: &str| {
            FromWorker::Ready(Ready {
                version: version.into(),
                ipc: IPC_VERSION,
                devices: vec![Device {
                    kind: "vulkan".into(),
                    name: name.into(),
                    description: String::new(),
                }],
                cpu_features: vec![],
                sandbox: Sandbox {
                    confined: vec![],
                    landlock_abi: None,
                },
            })
            .to_body()
        };
        assert!(matches!(
            FromWorker::parse(&ready("0.1.1\r", "GPU")),
            Err(MessageError::ControlCharacter("version"))
        ));
        assert!(matches!(
            FromWorker::parse(&ready("0.1.1", "G\u{9b}PU")),
            Err(MessageError::ControlCharacter("device name"))
        ));
        for name in [
            "G\u{2028}PU",
            "GPU\u{202e}",
            "\u{2066}GPU",
            "GPU\u{200f}",
            "G\u{061c}PU",
        ] {
            assert!(
                matches!(
                    FromWorker::parse(&ready("0.1.1", name)),
                    Err(MessageError::ControlCharacter("device name"))
                ),
                "{name:?}"
            );
        }
        assert!(FromWorker::parse(&ready("0.1.1", "Intel(R) HD Graphics P630 (KBL GT2)")).is_ok());
    }

    #[test]
    fn an_unknown_mode_parses_so_the_worker_can_answer_failed() {
        let body = br#"{"type":"begin","job":1,"mode":"stream","language":null,"prompt":null,"vad":false}"#;
        assert!(matches!(
            ToWorker::parse(body),
            Ok(ToWorker::Begin(Begin {
                mode: Mode::Unknown,
                ..
            }))
        ));
    }

    #[test]
    fn broken_utf8_is_refused() {
        let body = b"{\"type\":\"failed\",\"job\":1,\"message\":\"\xff\"}";
        assert!(matches!(
            FromWorker::parse(body),
            Err(MessageError::NotUtf8)
        ));
        assert!(matches!(
            ToWorker::parse(b"\xc3"),
            Err(MessageError::NotUtf8)
        ));
    }

    #[test]
    fn fields_are_refused_past_their_limits() {
        let begin = |language: &str, prompt: &str| {
            ToWorker::Begin(Begin {
                job: 1,
                mode: Mode::Whole,
                language: Some(language.into()),
                prompt: Some(prompt.into()),
                vad: false,
            })
            .to_body()
        };
        assert!(
            ToWorker::parse(&begin(&"a".repeat(MAX_LANGUAGE), &"p".repeat(MAX_PROMPT))).is_ok()
        );
        assert!(matches!(
            ToWorker::parse(&begin(&"a".repeat(MAX_LANGUAGE + 1), "")),
            Err(MessageError::TooLong("language"))
        ));
        assert!(matches!(
            ToWorker::parse(&begin("en", &"p".repeat(MAX_PROMPT + 1))),
            Err(MessageError::TooLong("prompt"))
        ));
        let cut = ToWorker::Cut(Cut {
            job: 1,
            seq: 0,
            prompt: Some("p".repeat(MAX_PROMPT + 1)),
        });
        assert!(matches!(
            ToWorker::parse(&cut.to_body()),
            Err(MessageError::TooLong("prompt"))
        ));
        for threads in [0, MAX_THREADS + 1] {
            let load = ToWorker::Load(Load {
                role: Role::Vad,
                file: key(),
                device: None,
                threads,
            });
            assert!(matches!(
                ToWorker::parse(&load.to_body()),
                Err(MessageError::Malformed(_))
            ));
        }
        let load = ToWorker::Load(Load {
            role: Role::Vad,
            file: key(),
            device: None,
            threads: MAX_THREADS,
        });
        assert!(ToWorker::parse(&load.to_body()).is_ok());

        let failed = |n: usize| {
            FromWorker::Failed {
                job: 1,
                message: "m".repeat(n),
            }
            .to_body()
        };
        assert!(FromWorker::parse(&failed(MAX_MESSAGE)).is_ok());
        assert!(matches!(
            FromWorker::parse(&failed(MAX_MESSAGE + 1)),
            Err(MessageError::TooLong("message"))
        ));
        let ready = |devices: usize, name: usize| {
            FromWorker::Ready(Ready {
                version: "0.1.1".into(),
                ipc: IPC_VERSION,
                devices: (0..devices)
                    .map(|_| Device {
                        kind: "vulkan".into(),
                        name: "n".repeat(name),
                        description: String::new(),
                    })
                    .collect(),
                cpu_features: vec![],
                sandbox: Sandbox {
                    confined: vec![],
                    landlock_abi: None,
                },
            })
            .to_body()
        };
        assert!(FromWorker::parse(&ready(MAX_DEVICES, MAX_NAME)).is_ok());
        assert!(matches!(
            FromWorker::parse(&ready(MAX_DEVICES + 1, 1)),
            Err(MessageError::TooLong("devices"))
        ));
        assert!(matches!(
            FromWorker::parse(&ready(1, MAX_NAME + 1)),
            Err(MessageError::TooLong("device name"))
        ));
    }

    #[test]
    fn a_malformed_reply_is_named_by_kind_and_place_never_by_what_the_worker_sent() {
        // A worker holds the transcript: what it sends after `ready` must not reach the service's log through the
        // error's words (add-service-log design 2, #254 review). serde quotes the value it refused; this does not.
        for body in [
            r#"{"type":"papaya marmalade lighthouse"}"#,
            r#"{"type":"done","job":0,"marmalade":1}"#,
            r#"{"type":"done","job":"marmalade"}"#,
            r#"{"marmalade"#,
        ] {
            let error = FromWorker::parse(body.as_bytes()).unwrap_err();
            let said = error.to_string();
            assert!(matches!(error, MessageError::Malformed(_)), "{said}");
            assert!(!said.contains("marmalade"), "{said}");
            assert!(said.starts_with("a malformed message: "), "{said}");
        }
        // Where serde knows the place, it is kept.
        let syntax = FromWorker::parse(br#"{"marmalade"#)
            .unwrap_err()
            .to_string();
        assert!(syntax.contains("at line 1 column"), "{syntax}");
    }
}
