// Generated from schema/earful.openrpc.json by clients/ts/scripts/generate.ts. Do not edit; run `just schema-gen`.

import type * as T from "./types.ts";

/** The protocol version this client was generated for. */
export const PROTOCOL_VERSION = "1.4.0";

/** Every method: its params and its result. */
export interface Methods {
  /** The first call on every connection: check the token and agree on the protocol. */
  "hello": { params: T.HelloParams; result: T.HelloResult };
  /** Start recording a dictation that goes to `sink`. */
  "dictation.start": { params: T.DictationStartParams; result: T.DictationStartResult };
  /** Stop recording, transcribe and deliver. */
  "dictation.finish": { params: T.DictationFinishParams; result: T.Empty };
  /** Discard a dictation; nothing is delivered and no result is kept. */
  "dictation.cancel": { params: T.DictationCancelParams; result: T.Empty };
  /** List the input devices. */
  "devices.list": { params: T.Empty; result: T.DevicesListResult };
  /** The current state, the same shape as `event.state`. */
  "dictation.status": { params: T.Empty; result: T.State };
  /** Receive the events of the given topics on this connection. */
  "events.subscribe": { params: T.EventsSubscribeParams; result: T.Empty };
  /** The last result with its text, or null. */
  "result.last": { params: T.Empty; result: T.ResultLastResult };
  /** Deliver a kept result again, to its first target or another. */
  "result.deliver": { params: T.ResultDeliverParams; result: T.Delivery };
  /** Copy a kept result to the clipboard through the service. */
  "result.copy": { params: T.ResultCopyParams; result: T.Empty };
  /** Delete the kept result. */
  "result.clear": { params: T.Empty; result: T.Empty };
  /** Stop the service once active sessions finish, or at once with `now`. */
  "service.stop": { params: T.ServiceStopParams; result: T.Empty };
  /** The current settings. */
  "config.get": { params: T.Empty; result: T.Config };
  /** Change settings; refused while a dictation is active. */
  "config.set": { params: T.ConfigSetParams; result: T.Config };
  /** The model catalogue, with what is installed and selected. */
  "models.list": { params: T.Empty; result: T.ModelsListResult };
  /** Download, verify and select a model; progress comes as `event.models`. An installed model is checked against its checksum first, and downloaded again when it fails. */
  "models.install": { params: T.ModelsInstallParams; result: T.Empty };
  /** Delete an installed model; refused while it downloads or is in use by a dictation. */
  "models.remove": { params: T.ModelsRemoveParams; result: T.Empty };
  /** Cancel a model download, or the check of an installed model. */
  "models.cancel": { params: T.ModelsCancelParams; result: T.ModelsCancelResult };
  /** Test input devices: open them and send their live levels as `event.devices`, carrying the returned `test_id`, to this connection only; subscribe to topic `devices` first (`events.subscribe`), or the test holds the devices open for nothing. It runs until `devices.unmonitor`, the connection closes, a dictation starts, another `devices.monitor` (from any client) replaces it, or 60 s pass. Nothing is recorded or kept; only levels leave the device test. Refused with `busy` while a dictation is active. */
  "devices.monitor": { params: T.DevicesMonitorParams; result: T.DevicesMonitorResult };
  /** Stop this connection's device test, if any, and close its devices. */
  "devices.unmonitor": { params: T.Empty; result: T.Empty };
}

/** Every event: the payload of its notification. */
export interface Events {
  /** The state, within 250 ms of every change. */
  "event.state": T.State;
  /** Input levels at 10 Hz while recording. */
  "event.level": T.Level;
  /** A finished dictation with its text, only to the client that started it, always before the `event.state` in which that dictation has ended (since protocol 1.1.0). */
  "event.result": T.DictationResult;
  /** Model download progress. */
  "event.models": T.ModelProgress;
  /** Live levels of the devices under test, at 10 Hz, only to the connection that asked (`devices.monitor`), with its `test_id`. */
  "event.devices": T.DeviceLevels;
}

/** The topic to subscribe to for each event. */
export const EVENT_TOPICS = {
  "event.state": "state",
  "event.level": "level",
  "event.result": "result",
  "event.models": "models",
  "event.devices": "devices",
} as const satisfies Record<keyof Events, T.Topic>;

/** The JSON-RPC error number of each protocol error. */
export const ERROR_NUMBERS = {
  protocol_too_old: 1001,
  protocol_too_new: 1002,
  busy: 1003,
  session_not_found: 1004,
  target_not_found: 1005,
  sink_unavailable: 1006,
  error_model: 1007,
  no_result: 1008,
  clipboard_unavailable: 1009,
  model_not_found: 1010,
  invalid_config: 1011,
} as const satisfies Record<T.ErrorCode, number>;
