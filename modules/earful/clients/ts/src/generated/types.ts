// Generated from schema/earful.openrpc.json by clients/ts/scripts/generate.ts. Do not edit; run `just schema-gen`.

/**
 * The Whisper backend the service runs on.
 */
export type Backend = "cpu" | "vulkan";

/**
 * What the service should run on, as the person chose it (`Config.backend`). `hello`'s `backend` says what it
 * does run on.
 */
export type BackendChoice = "auto" | "cpu" | "gpu";

/**
 * The client that connects.
 */
export interface ClientInfo {
  /**
   * The client's name, shown to people as a session's owner (for example `herdr-voice`).
   */
  name: string;
  /**
   * The client's own version.
   */
  version: string;
}

/**
 * Which clients may connect.
 */
export interface ClientsConfig {
  /**
   * Web page origins allowed to open the WebSocket (for example `https://app.example`); empty by default. Each
   * is fully trusted: a page from it that gets the token can do anything a client can. Set only in the config
   * file (or with `earful config set`), never through `config.set`; read when the service starts.
   */
  allowed_origins: string[];
}

/**
 * The client settings to change; fields left out keep their value.
 */
export interface ClientsPatch {
  /**
   * See `ClientsConfig.allowed_origins`.
   */
  allowed_origins?: string[];
}

/**
 * The service's settings, stored in `config.toml`.
 */
export interface Config {
  /**
   * What the service runs on: `auto`, `cpu` or `gpu`. A release chooses its build when the service starts, so a
   * change applies when the service next starts. Since protocol 1.3.0; a 1.2 service's config, which lacks it,
   * reads as `auto`.
   */
  backend?: BackendChoice;
  /**
   * Which clients may connect.
   */
  clients: ClientsConfig;
  /**
   * Seconds after which text Earful put on the clipboard is cleared, if Earful still owns the clipboard; 0
   * keeps it until something else is copied. It applies on X11 and through `wl-copy`, which Earful uses first on
   * Wayland when a clear is set; on Wayland without `wl-copy` the text stays until replaced. Since protocol
   * 1.2.0; a 1.1 service's config, which lacks it, reads as the default, 300.
   */
  clipboard_clear_s?: number;
  /**
   * The input device name, or `system` for the system default.
   */
  device: string;
  /**
   * Seconds without an active session before the service exits.
   */
  idle_exit_s: number;
  /**
   * The spoken language as an ISO 639-1 code, or `auto` to detect it.
   */
  language: string;
  /**
   * The recording limit in seconds.
   */
  limit_s: number;
  /**
   * The id of the Whisper model to use (from `models.list`).
   */
  model: string;
  /**
   * Replacement rules.
   */
  rules: Rule[];
  /**
   * Terms to bias recognition toward; at most 100, 80 characters each.
   */
  vocabulary: string[];
}

/**
 * The settings to change; fields left out keep their value.
 */
export interface ConfigPatch {
  /**
   * See `Config.backend`.
   */
  backend?: BackendChoice;
  /**
   * See `Config.clients`.
   */
  clients?: ClientsPatch;
  /**
   * See `Config.clipboard_clear_s`.
   */
  clipboard_clear_s?: number;
  /**
   * See `Config.device`.
   */
  device?: string;
  /**
   * See `Config.idle_exit_s`.
   */
  idle_exit_s?: number;
  /**
   * See `Config.language`.
   */
  language?: string;
  /**
   * See `Config.limit_s`.
   */
  limit_s?: number;
  /**
   * See `Config.model`.
   */
  model?: string;
  /**
   * See `Config.rules`.
   */
  rules?: Rule[];
  /**
   * See `Config.vocabulary`.
   */
  vocabulary?: string[];
}

/**
 * Change settings. Refused with `busy` while a dictation is active, and with `invalid_config` when the patch
 * names `clients`: allowed origins are set only in the config file.
 */
export interface ConfigSetParams {
  /**
   * The settings to change.
   */
  patch: ConfigPatch;
}

/**
 * Which text of a result to copy.
 */
export type CopyVariant = "final" | "raw";

/**
 * How a delivery ended.
 */
export interface Delivery {
  /**
   * How it ended.
   */
  code: OutcomeCode;
  /**
   * What failed, in the sink's own words, for `kept` (since protocol 1.2.0), such as why the clipboard could not
   * be reached. Shown as is, never parsed.
   */
  detail?: string;
  /**
   * Notes, possibly none.
   */
  notes: Note[];
  /**
   * Why, for `fallback_copied` and `kept`.
   */
  reason?: Reason;
}

/**
 * An input device.
 */
export interface Device {
  /**
   * Whether it is the system's current default input.
   */
  default: boolean;
  /**
   * The device name, as the config's `device` takes it.
   */
  name: string;
}

/**
 * One device's level during a device test.
 */
export interface DeviceLevel {
  /**
   * Why the device cannot be tested (not found, cannot be opened); left out when it can.
   */
  detail?: string;
  /**
   * Eight levels between 0 and 1, oldest first, on the scale of `event.level`; all 0 when the device cannot
   * be tested.
   *
   * @minItems 8
   * @maxItems 8
   */
  levels: [number, number, number, number, number, number, number, number];
  /**
   * The device name, as `devices.list` gives it.
   */
  name: string;
}

/**
 * The levels of the devices under test, as `event.devices`.
 */
export interface DeviceLevels {
  /**
   * Each device under test, in the order asked for.
   */
  devices: DeviceLevel[];
  /**
   * True on the last event of a test: it was stopped or replaced, its connection closed, a dictation started, or
   * 60 seconds passed. The devices are closed by then, so its levels are all 0.
   */
  ended: boolean;
  /**
   * The test these levels belong to (`devices.monitor`'s `test_id`). All events of a test come before those of
   * a test that replaces it.
   */
  test_id: string;
}

export type DevicesListResult = Device[];

/**
 * Test input devices: their live levels come as `event.devices` to this connection only.
 */
export interface DevicesMonitorParams {
  /**
   * The devices to test, by name as `devices.list` gives them; every listed device when left out. At most 8
   * are opened; names past that are left out. A name `devices.list` does not give is reported as not found and
   * never opened. An empty list is invalid params.
   */
  devices?: string[];
}

/**
 * The device test that `devices.monitor` started.
 */
export interface DevicesMonitorResult {
  /**
   * Names this test in its `event.devices`; events with another id belong to a test this one replaced.
   */
  test_id: string;
}

/**
 * Discard a dictation; nothing is delivered or kept.
 */
export interface DictationCancelParams {
  /**
   * The session id.
   */
  id: string;
}

/**
 * Stop recording, transcribe and deliver.
 */
export interface DictationFinishParams {
  /**
   * The session id.
   */
  id: string;
}

/**
 * The text of a finished dictation. Sent only to the client that started it or asks for it.
 */
export interface DictationResult {
  /**
   * The session id.
   */
  id: string;
  /**
   * How it ended.
   */
  outcome: Outcome;
  /**
   * The transcript before replacement rules.
   */
  raw: string;
  /**
   * The sink it was meant for.
   */
  sink: Sink;
  /**
   * The terminal, for sink `herdr-terminal`.
   */
  target?: Target;
  /**
   * The final text, as delivered.
   */
  text: string;
}

/**
 * Start a dictation.
 */
export interface DictationStartParams {
  /**
   * Recording limit in seconds for this dictation; the config's limit when left out.
   */
  limit_s?: number;
  /**
   * Where the text goes.
   */
  sink: Sink;
  /**
   * The terminal, for sink `herdr-terminal`.
   */
  target?: Target;
}

/**
 * The dictation that started.
 */
export interface DictationStartResult {
  /**
   * The session id.
   */
  id: string;
}

/**
 * An empty object: the params or result of a call that needs none.
 */
export interface Empty {}

/**
 * Why a call failed.
 */
export type ErrorCode =
  | "protocol_too_old"
  | "protocol_too_new"
  | "busy"
  | "session_not_found"
  | "target_not_found"
  | "sink_unavailable"
  | "error_model"
  | "no_result"
  | "clipboard_unavailable"
  | "model_not_found"
  | "invalid_config";

/**
 * The `data` of every protocol error.
 */
export interface ErrorData {
  /**
   * For `protocol_too_old` and `protocol_too_new`: the protocol the client asked for.
   */
  client_protocol?: string;
  /**
   * The error code as a string.
   */
  code: ErrorCode;
  /**
   * Human-readable detail, such as the invalid setting.
   */
  detail?: string;
  /**
   * For `busy`: the client that owns the active dictation.
   */
  owner?: string;
  /**
   * More detail, when there is any.
   */
  reason?: Reason;
  /**
   * For `protocol_too_old` and `protocol_too_new`: the protocol the service speaks.
   */
  service_protocol?: string;
  /**
   * For `busy`: where the active dictation's text goes.
   */
  target_label?: string;
}

/**
 * Subscribe this connection to events.
 */
export interface EventsSubscribeParams {
  /**
   * The topics to receive.
   */
  topics: Topic[];
}

/**
 * The first call on every connection.
 */
export interface HelloParams {
  /**
   * Who is connecting.
   */
  client: ClientInfo;
  /**
   * The protocol version the client needs, `MAJOR.MINOR` or `MAJOR.MINOR.PATCH`.
   */
  protocol: string;
  /**
   * The token from `connection.json` or `earful service connect --json`.
   */
  token: string;
}

/**
 * What the service offers.
 */
export interface HelloResult {
  /**
   * The Whisper backend in use.
   */
  backend: Backend;
  /**
   * The backends this Earful can run on: `cpu`, and `vulkan` when it has GPU support (a release with its Vulkan
   * build, or a Vulkan build). Whether a GPU answers is known only once it runs on one (`backend`). Since protocol
   * 1.3.0; empty from an older service.
   */
  backends?: Backend[];
  /**
   * Optional features this service has (later minor versions add `pause`, `cleanup`, `history`, `stats`,
   * `queue`). Empty in protocol 1.0.0.
   */
  features: string[];
  /**
   * The protocol version the service speaks, `MAJOR.MINOR.PATCH`.
   */
  protocol: string;
  /**
   * Earful's own version.
   */
  service_version: string;
  /**
   * The sinks this build can deliver to.
   */
  sinks: Sink[];
}

/**
 * Input levels while recording, as `event.level` at 10 Hz.
 */
export interface Level {
  /**
   * The session id.
   */
  id: string;
  /**
   * Eight levels between 0 and 1, oldest first.
   *
   * @minItems 8
   * @maxItems 8
   */
  levels: [number, number, number, number, number, number, number, number];
}

/**
 * A Whisper model in the catalogue.
 */
export interface ModelEntry {
  /**
   * Whether it is a companion model (the voice activity model) that every Whisper model needs. A companion is
   * installed with the first Whisper model and cannot be selected; while it is missing, `State.needs` holds
   * `model`.
   */
  companion: boolean;
  /**
   * Whether the model always runs on the CPU, whatever `Config.backend` says and whatever `hello.backend`
   * reports: the engine's GPU path gives wrong text for it. Left out when false. Since protocol 1.4.0.
   */
  cpu_only?: boolean;
  /**
   * Whether the model only knows English.
   */
  english_only: boolean;
  /**
   * The model id (for example `base` or `base.en`).
   */
  id: string;
  /**
   * Whether it is installed and verified.
   */
  installed: boolean;
  /**
   * Whether the config selects it.
   */
  selected: boolean;
  /**
   * The download size in bytes.
   */
  size_bytes: number;
}

/**
 * Progress of a model download, as `event.models`.
 */
export interface ModelProgress {
  /**
   * Why it failed, for state `failed`.
   */
  detail?: string;
  /**
   * The model id.
   */
  id: string;
  /**
   * Bytes received so far.
   */
  received_bytes: number;
  /**
   * Where the download is.
   */
  state: ModelProgressState;
  /**
   * The download size in bytes.
   */
  total_bytes: number;
}

/**
 * Where a model install is. Installing an installed model sends `verifying` first; a file that fails that check
 * is downloaded again (`downloading`, `verifying` again).
 */
export type ModelProgressState = "downloading" | "verifying" | "installed" | "failed" | "cancelled";

/**
 * Cancel a model download.
 */
export interface ModelsCancelParams {
  /**
   * The model id.
   */
  id: string;
}

/**
 * Whether a download was cancelled.
 */
export interface ModelsCancelResult {
  /**
   * True when a download of the model was running and is now cancelled (`event.models` then sends state
   * `cancelled`); false when none was running, or it had already finished verifying and is being installed.
   */
  cancelled: boolean;
}

/**
 * Download, verify and select a model. Returns at once; progress comes as `event.models`.
 */
export interface ModelsInstallParams {
  /**
   * The model id.
   */
  id: string;
}

export type ModelsListResult = ModelEntry[];

/**
 * Delete an installed model. Refused with `busy` while it downloads (cancel it first with `models.cancel`), or
 * while it is selected and a dictation is active.
 */
export interface ModelsRemoveParams {
  /**
   * The model id.
   */
  id: string;
}

/**
 * Something the service needs before it can dictate.
 */
export type Need = "model";

/**
 * A note on a dictation.
 */
export interface Note {
  /**
   * What happened.
   */
  code: NoteCode;
  /**
   * More detail, when there is any.
   */
  reason?: Reason;
}

/**
 * Something worth knowing about a dictation that did not change its outcome.
 */
export type NoteCode = "joined_lines" | "mic_lost" | "device_fallback" | "unconfirmed" | "gpu_fallback";

/**
 * How the last dictation ended. Holds no text.
 */
export interface Outcome {
  /**
   * When it ended (RFC 3339).
   */
  at: string;
  /**
   * How it ended.
   */
  code: OutcomeCode;
  /**
   * Human-readable detail, such as the device that failed to open. Never transcript text. For a failure in the
   * speech engine it is one plain sentence, which may name a step in the herdr-voice mod (such as "choose another
   * model in Voice: settings"); other clients get the same words.
   */
  detail?: string;
  /**
   * The session id.
   */
  id: string;
  /**
   * Notes, possibly none.
   */
  notes: Note[];
  /**
   * Why, for `fallback_copied` and `kept` (always set) and other codes when known.
   */
  reason?: Reason;
}

/**
 * How a dictation or delivery ended.
 */
export type OutcomeCode =
  | "inserted"
  | "returned"
  | "copied"
  | "fallback_copied"
  | "kept"
  | "no_speech"
  | "cancelled"
  | "error_no_mic"
  | "error_mic"
  | "error_model"
  | "error_internal";

/**
 * More detail on an outcome, note or error.
 */
export type Reason = "target_gone" | "insert_failed" | "too_large" | "clipboard_unavailable";

/**
 * Copy a kept result to the clipboard through the service.
 */
export interface ResultCopyParams {
  /**
   * The result's session id; the last result when left out.
   */
  id?: string;
  /**
   * Which text; `final` when left out.
   */
  variant?: CopyVariant;
}

/**
 * Deliver a kept result again.
 */
export interface ResultDeliverParams {
  /**
   * The result's session id; the last result when left out.
   */
  id?: string;
  /**
   * Where it goes.
   */
  sink: Sink;
  /**
   * The terminal, for sink `herdr-terminal`.
   */
  target?: Target;
}

export type ResultLastResult = DictationResult | null;

/**
 * A replacement rule, applied once after recognition to whole words, ignoring case.
 */
export interface Rule {
  /**
   * The words to find.
   */
  from: string;
  /**
   * What to put instead.
   */
  to: string;
}

/**
 * Stop the service.
 */
export interface ServiceStopParams {
  /**
   * Cancel active sessions and stop at once; otherwise stop once they finish.
   */
  now?: boolean;
}

/**
 * One dictation. Holds no text.
 */
export interface Session {
  /**
   * The input device in use.
   */
  device: string;
  /**
   * The session id.
   */
  id: string;
  /**
   * The recording limit in milliseconds; clients warn in the last 30 seconds.
   */
  limit_ms: number;
  /**
   * The client name from `hello` that started it, or `cli`.
   */
  owner: string;
  /**
   * Milliseconds recorded so far.
   */
  recorded_ms: number;
  /**
   * When it started (RFC 3339).
   */
  started_at: string;
  /**
   * Where the session is.
   */
  state: SessionState;
  /**
   * A short label for where the text goes (a terminal, `clipboard`, or the client).
   */
  target_label: string;
}

/**
 * Where a session is in its life.
 */
export type SessionState = "starting" | "recording" | "transcribing" | "delivering";

/**
 * Where the text of a dictation goes.
 */
export type Sink = "return" | "clipboard" | "herdr-terminal";

/**
 * The service's state, from `dictation.status` and `event.state`. Holds no text.
 */
export interface State {
  /**
   * How the last dictation ended, or null before the first. Always sent.
   */
  last_outcome: Outcome | null;
  /**
   * What is missing before a dictation can start; left out when nothing is.
   */
  needs?: Need[];
  /**
   * Active sessions; empty when idle.
   */
  sessions: Session[];
}

/**
 * The terminal a `herdr-terminal` delivery goes to, fixed when the dictation starts.
 */
export interface Target {
  /**
   * The machine the terminal runs on, when it is not the local one: its name in herdr-core (`box`).
   */
  machine?: string;
  /**
   * The herdr terminal id (for example `t7`, `t1b`). Never a name: herdr reuses names, ids are fixed.
   */
  terminal: string;
}

/**
 * A kind of event.
 */
export type Topic = "state" | "level" | "result" | "models" | "devices";
