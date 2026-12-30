//! Every request, reply and event payload of protocol 1.0.0 (`docs/architecture.md` §4).
//!
//! Doc comments become the descriptions in the schema, so they are written for client authors. Field names are
//! the wire names. Clients must ignore fields and enum values they do not know (ADR 0010).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// An empty object: the params or result of a call that needs none.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Empty {}

// ---------------------------------------------------------------------------------------------------------------
// hello

/// The client that connects.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ClientInfo {
    /// The client's name, shown to people as a session's owner (for example `herdr-voice`).
    pub name: String,
    /// The client's own version.
    pub version: String,
}

/// The first call on every connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HelloParams {
    /// The token from `connection.json` or `earful service connect --json`.
    pub token: String,
    /// Who is connecting.
    pub client: ClientInfo,
    /// The protocol version the client needs, `MAJOR.MINOR` or `MAJOR.MINOR.PATCH`.
    pub protocol: String,
}

/// The Whisper backend the service runs on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Backend {
    /// Inference on the CPU.
    Cpu,
    /// Inference on the GPU through Vulkan.
    Vulkan,
    /// A value from a later minor version that this version does not know. Never sent; clients ignore it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// What the service offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HelloResult {
    /// Earful's own version.
    pub service_version: String,
    /// The protocol version the service speaks, `MAJOR.MINOR.PATCH`.
    pub protocol: String,
    /// Optional features this service has (later minor versions add `pause`, `cleanup`, `history`, `stats`,
    /// `queue`). Empty in protocol 1.0.0.
    pub features: Vec<String>,
    /// The sinks this build can deliver to.
    pub sinks: Vec<Sink>,
    /// The Whisper backend in use.
    pub backend: Backend,
    /// The backends this Earful can run on: `cpu`, and `vulkan` when it has GPU support (a release with its Vulkan
    /// build, or a Vulkan build). Whether a GPU answers is known only once it runs on one (`backend`). Since protocol
    /// 1.3.0; empty from an older service.
    #[serde(default)]
    pub backends: Vec<Backend>,
}

// ---------------------------------------------------------------------------------------------------------------
// dictation.*

/// Where the text of a dictation goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum Sink {
    /// The client gets the text in `event.result` and `result.last` and inserts it itself. The text is one line
    /// (line breaks joined into spaces) without control characters, but not fully sanitised: it may hold
    /// bidirectional controls, which a client that types or shows it must remove first.
    Return,
    /// The system clipboard.
    Clipboard,
    /// A herdr terminal, pasted without pressing Enter. Needs a `target`.
    HerdrTerminal,
    /// A value from a later minor version that this version does not know. Never sent; clients ignore it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// The terminal a `herdr-terminal` delivery goes to, fixed when the dictation starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Target {
    /// The herdr terminal id (for example `t7`, `t1b`). Never a name: herdr reuses names, ids are fixed.
    #[schemars(
        regex(pattern = r"^t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$"),
        length(max = 16)
    )]
    pub terminal: String,
    /// The machine the terminal runs on, when it is not the local one: its name in herdr-core (`box`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(regex(pattern = r"^[a-z0-9][a-z0-9._-]*$"), length(min = 1, max = 32))]
    pub machine: Option<String>,
}

impl Target {
    /// Whether `terminal` is a herdr terminal id (`t`, a digit 1-9, then herdr's id symbols) of at most 16
    /// characters, and `machine`, when given, 1-32 of `a-z 0-9 . _ -` starting with a letter or digit: the
    /// schema's patterns.
    pub fn is_valid(&self) -> bool {
        const ID_SYMBOLS: &str = "0123456789bcdfghjkmnpqrstvwxyz";
        let t = self.terminal.as_bytes();
        let terminal = t.len() >= 2
            && t.len() <= 16
            && t[0] == b't'
            && (b'1'..=b'9').contains(&t[1])
            && t[2..].iter().all(|b| ID_SYMBOLS.as_bytes().contains(b));
        let machine = self.machine.as_deref().is_none_or(|m| {
            let starts = m.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit());
            let allowed = m.chars().all(|c| {
                c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-')
            });
            starts && allowed && m.len() <= 32
        });
        terminal && machine
    }
}

/// Start a dictation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DictationStartParams {
    /// Where the text goes.
    pub sink: Sink,
    /// The terminal, for sink `herdr-terminal`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Target>,
    /// Recording limit in seconds for this dictation; the config's limit when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_s: Option<u32>,
}

/// The dictation that started.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DictationStartResult {
    /// The session id.
    pub id: String,
}

/// Stop recording, transcribe and deliver.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DictationFinishParams {
    /// The session id.
    pub id: String,
}

/// Discard a dictation; nothing is delivered or kept.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DictationCancelParams {
    /// The session id.
    pub id: String,
}

// ---------------------------------------------------------------------------------------------------------------
// State

/// Where a session is in its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    /// Waiting for the first audio frames. Clients tell people to speak only after this.
    Starting,
    /// Audio is being recorded.
    Recording,
    /// The recording is being transcribed.
    Transcribing,
    /// The text is being delivered to the sink.
    Delivering,
    /// A value from a later minor version that this version does not know. Never sent; clients ignore it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// One dictation. Holds no text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Session {
    /// The session id.
    pub id: String,
    /// Where the session is.
    pub state: SessionState,
    /// The client name from `hello` that started it, or `cli`.
    pub owner: String,
    /// When it started (RFC 3339).
    #[schemars(extend("format" = "date-time"))]
    pub started_at: String,
    /// Milliseconds recorded so far.
    pub recorded_ms: u64,
    /// The recording limit in milliseconds; clients warn in the last 30 seconds.
    pub limit_ms: u64,
    /// A short label for where the text goes (a terminal, `clipboard`, or the client).
    pub target_label: String,
    /// The input device in use.
    pub device: String,
}

/// How a dictation or delivery ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OutcomeCode {
    /// Inserted into the target terminal.
    Inserted,
    /// Handed to the client (sink `return`).
    Returned,
    /// Put on the clipboard (sink `clipboard`).
    Copied,
    /// Could not reach the target, so put on the clipboard; carries a `reason`.
    FallbackCopied,
    /// Neither delivered nor copied, kept as the last result; carries a `reason`.
    Kept,
    /// The recording held no speech; nothing delivered.
    NoSpeech,
    /// Cancelled; nothing delivered or kept.
    Cancelled,
    /// No input device.
    ErrorNoMic,
    /// The input device failed to open or broke.
    ErrorMic,
    /// No usable model, or inference failed.
    ErrorModel,
    /// Anything else, including a service that died during the dictation.
    ErrorInternal,
    /// A value from a later minor version that this version does not know. Never sent; clients ignore it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// More detail on an outcome, note or error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// The target terminal went away.
    TargetGone,
    /// herdr-core refused the paste.
    InsertFailed,
    /// The text was larger than 64 KiB.
    TooLarge,
    /// The desktop gives Earful no clipboard access.
    ClipboardUnavailable,
    /// A value from a later minor version that this version does not know. Never sent; clients ignore it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// Something worth knowing about a dictation that did not change its outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum NoteCode {
    /// Line breaks were replaced by spaces: dictated text is always one line.
    JoinedLines,
    /// The microphone went away during recording; what was captured was delivered.
    MicLost,
    /// The configured device was missing, so the default was used.
    DeviceFallback,
    /// The text was sent to the terminal, but herdr-core did not confirm it afterwards; it was not copied.
    Unconfirmed,
    /// The GPU speech engine crashed, so Earful now runs on the CPU: for the rest of the service's life, and, unless
    /// `EARFUL_VARIANT` chose the build, from now on, since it saved `backend = "cpu"` (the person can switch back).
    /// On the next outcome after the switch: the retried dictation's, or the next one's after a crash with no
    /// dictation. Since protocol 1.5.0.
    GpuFallback,
    /// A value from a later minor version that this version does not know. Never sent; clients ignore it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// A note on a dictation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Note {
    /// What happened.
    pub code: NoteCode,
    /// More detail, when there is any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
}

/// How the last dictation ended. Holds no text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Outcome {
    /// The session id.
    pub id: String,
    /// How it ended.
    pub code: OutcomeCode,
    /// Why, for `fallback_copied` and `kept` (always set) and other codes when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    /// Human-readable detail, such as the device that failed to open. Never transcript text. For a failure in the
    /// speech engine it is one plain sentence, which may name a step in the herdr-voice mod (such as "choose another
    /// model in Voice: settings"); other clients get the same words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Notes, possibly none.
    pub notes: Vec<Note>,
    /// When it ended (RFC 3339).
    #[schemars(extend("format" = "date-time"))]
    pub at: String,
}

/// Something the service needs before it can dictate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Need {
    /// No usable Whisper model is installed.
    Model,
    /// A value from a later minor version that this version does not know. Never sent; clients ignore it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// The service's state, from `dictation.status` and `event.state`. Holds no text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[schemars(transform = require_last_outcome)]
pub struct State {
    /// Active sessions; empty when idle.
    pub sessions: Vec<Session>,
    /// How the last dictation ended, or null before the first. Always sent.
    pub last_outcome: Option<Outcome>,
    /// What is missing before a dictation can start; left out when nothing is.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub needs: Vec<Need>,
}

/// `last_outcome` is always sent, as null before the first dictation; schemars would mark it optional.
fn require_last_outcome(schema: &mut schemars::Schema) {
    if let Some(serde_json::Value::Array(required)) = schema.get_mut("required") {
        required.push("last_outcome".into());
    }
}

// ---------------------------------------------------------------------------------------------------------------
// devices.list

/// An input device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Device {
    /// The device name, as the config's `device` takes it.
    pub name: String,
    /// Whether it is the system's current default input.
    pub default: bool,
}

/// The input devices.
pub type DevicesListResult = Vec<Device>;

// ---------------------------------------------------------------------------------------------------------------
// devices.monitor, devices.unmonitor

/// The most devices one test opens at once.
pub const MONITOR_MAX_DEVICES: usize = 8;
/// How long a device test runs before the service ends it, in seconds; call `devices.monitor` again to go on.
pub const MONITOR_MAX_S: u64 = 60;

/// Test input devices: their live levels come as `event.devices` to this connection only.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DevicesMonitorParams {
    /// The devices to test, by name as `devices.list` gives them; every listed device when left out. At most 8
    /// are opened; names past that are left out. A name `devices.list` does not give is reported as not found and
    /// never opened. An empty list is invalid params.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub devices: Option<Vec<String>>,
}

/// The device test that `devices.monitor` started.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DevicesMonitorResult {
    /// Names this test in its `event.devices`; events with another id belong to a test this one replaced.
    pub test_id: String,
}

/// One device's level during a device test.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DeviceLevel {
    /// The device name, as `devices.list` gives it.
    pub name: String,
    /// Eight levels between 0 and 1, oldest first, on the scale of `event.level`; all 0 when the device cannot
    /// be tested.
    pub levels: [f32; 8],
    /// Why the device cannot be tested (not found, cannot be opened); left out when it can.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// The levels of the devices under test, as `event.devices`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DeviceLevels {
    /// The test these levels belong to (`devices.monitor`'s `test_id`). All events of a test come before those of
    /// a test that replaces it.
    pub test_id: String,
    /// Each device under test, in the order asked for.
    pub devices: Vec<DeviceLevel>,
    /// True on the last event of a test: it was stopped or replaced, its connection closed, a dictation started, or
    /// 60 seconds passed. The devices are closed by then, so its levels are all 0.
    pub ended: bool,
}

// ---------------------------------------------------------------------------------------------------------------
// events.subscribe

/// A kind of event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Topic {
    /// `event.state`.
    State,
    /// `event.level`.
    Level,
    /// `event.result`.
    Result,
    /// `event.models`.
    Models,
    /// `event.devices`, only for this connection's device test (`devices.monitor`).
    Devices,
}

/// Subscribe this connection to events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EventsSubscribeParams {
    /// The topics to receive.
    pub topics: Vec<Topic>,
}

// ---------------------------------------------------------------------------------------------------------------
// result.*

/// The text of a finished dictation. Sent only to the client that started it or asks for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DictationResult {
    /// The session id.
    pub id: String,
    /// The final text, as delivered.
    pub text: String,
    /// The transcript before replacement rules.
    pub raw: String,
    /// The sink it was meant for.
    pub sink: Sink,
    /// The terminal, for sink `herdr-terminal`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Target>,
    /// How it ended.
    pub outcome: Outcome,
}

/// The last result, or null when there is none.
pub type ResultLastResult = Option<DictationResult>;

/// Deliver a kept result again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ResultDeliverParams {
    /// The result's session id; the last result when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Where it goes.
    pub sink: Sink,
    /// The terminal, for sink `herdr-terminal`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Target>,
}

/// How a delivery ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Delivery {
    /// How it ended.
    pub code: OutcomeCode,
    /// Why, for `fallback_copied` and `kept`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    /// Notes, possibly none.
    pub notes: Vec<Note>,
    /// What failed, in the sink's own words, for `kept` (since protocol 1.2.0), such as why the clipboard could not
    /// be reached. Shown as is, never parsed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Which text of a result to copy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CopyVariant {
    /// The final text.
    #[default]
    Final,
    /// The transcript before replacement rules.
    Raw,
}

/// Copy a kept result to the clipboard through the service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ResultCopyParams {
    /// The result's session id; the last result when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Which text; `final` when left out.
    #[serde(default)]
    pub variant: CopyVariant,
}

// ---------------------------------------------------------------------------------------------------------------
// service.stop

/// Stop the service.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ServiceStopParams {
    /// Cancel active sessions and stop at once; otherwise stop once they finish.
    #[serde(default)]
    pub now: bool,
}

// ---------------------------------------------------------------------------------------------------------------
// config.*

/// A replacement rule, applied once after recognition to whole words, ignoring case.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Rule {
    /// The words to find.
    pub from: String,
    /// What to put instead.
    pub to: String,
}

/// Which clients may connect.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ClientsConfig {
    /// Web page origins allowed to open the WebSocket (for example `https://app.example`); empty by default. Each
    /// is fully trusted: a page from it that gets the token can do anything a client can. Set only in the config
    /// file (or with `earful config set`), never through `config.set`; read when the service starts.
    pub allowed_origins: Vec<String>,
}

/// The default `Config.clipboard_clear_s`, in seconds.
pub const CLIPBOARD_CLEAR_S_DEFAULT: u32 = 300;

fn default_clipboard_clear_s() -> u32 {
    CLIPBOARD_CLEAR_S_DEFAULT
}

/// What the service should run on, as the person chose it (`Config.backend`). `hello`'s `backend` says what it
/// does run on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BackendChoice {
    /// The GPU through Vulkan when one answers, else the fastest CPU build.
    #[default]
    Auto,
    /// The fastest CPU build for this CPU; the GPU is not tried.
    Cpu,
    /// The GPU through Vulkan; the CPU when no GPU answers, with a warning in the service's log.
    Gpu,
    /// A value from a later minor version that this version does not know. Never sent; the service refuses it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// The service's settings, stored in `config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Config {
    /// The id of the Whisper model to use (from `models.list`).
    pub model: String,
    /// The spoken language as an ISO 639-1 code, or `auto` to detect it.
    pub language: String,
    /// Terms to bias recognition toward; at most 100, 80 characters each.
    pub vocabulary: Vec<String>,
    /// Replacement rules.
    pub rules: Vec<Rule>,
    /// The recording limit in seconds.
    pub limit_s: u32,
    /// The input device name, or `system` for the system default.
    pub device: String,
    /// Seconds without an active session before the service exits.
    pub idle_exit_s: u32,
    /// Seconds after which text Earful put on the clipboard is cleared, if Earful still owns the clipboard; 0
    /// keeps it until something else is copied. It applies on X11 and through `wl-copy`, which Earful uses first on
    /// Wayland when a clear is set; on Wayland without `wl-copy` the text stays until replaced. Since protocol
    /// 1.2.0; a 1.1 service's config, which lacks it, reads as the default, 300.
    #[serde(default = "default_clipboard_clear_s")]
    pub clipboard_clear_s: u32,
    /// What the service runs on: `auto`, `cpu` or `gpu`. A release chooses its build when the service starts, so a
    /// change applies when the service next starts. Since protocol 1.3.0; a 1.2 service's config, which lacks it,
    /// reads as `auto`.
    #[serde(default)]
    pub backend: BackendChoice,
    /// Which clients may connect.
    pub clients: ClientsConfig,
}

/// The settings to change; fields left out keep their value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConfigPatch {
    /// See `Config.model`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// See `Config.language`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// See `Config.vocabulary`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vocabulary: Option<Vec<String>>,
    /// See `Config.rules`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<Vec<Rule>>,
    /// See `Config.limit_s`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_s: Option<u32>,
    /// See `Config.device`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// See `Config.idle_exit_s`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_exit_s: Option<u32>,
    /// See `Config.clipboard_clear_s`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clipboard_clear_s: Option<u32>,
    /// See `Config.backend`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<BackendChoice>,
    /// See `Config.clients`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clients: Option<ClientsPatch>,
}

/// The client settings to change; fields left out keep their value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ClientsPatch {
    /// See `ClientsConfig.allowed_origins`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_origins: Option<Vec<String>>,
}

/// Change settings. Refused with `busy` while a dictation is active, and with `invalid_config` when the patch
/// names `clients`: allowed origins are set only in the config file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConfigSetParams {
    /// The settings to change.
    pub patch: ConfigPatch,
}

// ---------------------------------------------------------------------------------------------------------------
// models.*

/// A Whisper model in the catalogue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelEntry {
    /// The model id (for example `base` or `base.en`).
    pub id: String,
    /// The download size in bytes.
    pub size_bytes: u64,
    /// Whether the model only knows English.
    pub english_only: bool,
    /// Whether it is installed and verified.
    pub installed: bool,
    /// Whether the config selects it.
    pub selected: bool,
    /// Whether it is a companion model (the voice activity model) that every Whisper model needs. A companion is
    /// installed with the first Whisper model and cannot be selected; while it is missing, `State.needs` holds
    /// `model`.
    pub companion: bool,
    /// Whether the model always runs on the CPU, whatever `Config.backend` says and whatever `hello.backend`
    /// reports: the engine's GPU path gives wrong text for it. Left out when false. Since protocol 1.4.0.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cpu_only: bool,
}

/// The model catalogue.
pub type ModelsListResult = Vec<ModelEntry>;

/// Download, verify and select a model. Returns at once; progress comes as `event.models`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelsInstallParams {
    /// The model id.
    pub id: String,
}

/// Delete an installed model. Refused with `busy` while it downloads (cancel it first with `models.cancel`), or
/// while it is selected and a dictation is active.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelsRemoveParams {
    /// The model id.
    pub id: String,
}

/// Cancel a model download.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelsCancelParams {
    /// The model id.
    pub id: String,
}

/// Whether a download was cancelled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelsCancelResult {
    /// True when a download of the model was running and is now cancelled (`event.models` then sends state
    /// `cancelled`); false when none was running, or it had already finished verifying and is being installed.
    pub cancelled: bool,
}

/// Where a model install is. Installing an installed model sends `verifying` first; a file that fails that check
/// is downloaded again (`downloading`, `verifying` again).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ModelProgressState {
    /// Downloading.
    Downloading,
    /// Checking the checksum.
    Verifying,
    /// Installed and selected.
    Installed,
    /// The download or check failed; `detail` says why. No partial download is left. An installed file that did
    /// not match its checksum was deleted, so the model is not installed, unless `detail` says it could not be
    /// deleted; one that could not be read is kept.
    Failed,
    /// `models.cancel` stopped it. No partial download is left. An installed file whose check was stopped is kept;
    /// one that had already failed its check was deleted, so a reinstall cancelled during its new download leaves
    /// the model not installed.
    Cancelled,
    /// A value from a later minor version that this version does not know. Never sent; clients ignore it.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// Progress of a model download, as `event.models`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ModelProgress {
    /// The model id.
    pub id: String,
    /// Where the download is.
    pub state: ModelProgressState,
    /// Bytes received so far.
    pub received_bytes: u64,
    /// The download size in bytes.
    pub total_bytes: u64,
    /// Why it failed, for state `failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

// ---------------------------------------------------------------------------------------------------------------
// events

/// Input levels while recording, as `event.level` at 10 Hz.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Level {
    /// The session id.
    pub id: String,
    /// Eight levels between 0 and 1, oldest first.
    pub levels: [f32; 8],
}
