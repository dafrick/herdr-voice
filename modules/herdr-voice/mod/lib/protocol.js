// Generated from modules/earful/schema/earful.openrpc.json by modules/herdr-voice/scripts/protocol.ts.
// Do not edit; run `just mod-protocol-gen`.

/** The protocol version of the schema these tables come from. `hello` asks for `NEEDED_PROTOCOL` (earful.js). */
export const PROTOCOL_VERSION = "1.5.0";

/** Every method, with the names of its params and which of them are required. */
export const METHODS = {
  "hello": { params: ["client","protocol","token"], required: ["client","protocol","token"] },
  "dictation.start": { params: ["limit_s","sink","target"], required: ["sink"] },
  "dictation.finish": { params: ["id"], required: ["id"] },
  "dictation.cancel": { params: ["id"], required: ["id"] },
  "devices.list": { params: [], required: [] },
  "dictation.status": { params: [], required: [] },
  "events.subscribe": { params: ["topics"], required: ["topics"] },
  "result.last": { params: [], required: [] },
  "result.deliver": { params: ["id","sink","target"], required: ["sink"] },
  "result.copy": { params: ["id","variant"], required: [] },
  "result.clear": { params: [], required: [] },
  "service.stop": { params: ["now"], required: [] },
  "config.get": { params: [], required: [] },
  "config.set": { params: ["patch"], required: ["patch"] },
  "models.list": { params: [], required: [] },
  "models.install": { params: ["id"], required: ["id"] },
  "models.remove": { params: ["id"], required: ["id"] },
  "models.cancel": { params: ["id"], required: ["id"] },
  "devices.monitor": { params: ["devices"], required: [] },
  "devices.unmonitor": { params: [], required: [] },
};

/** The topic to subscribe to for each event. */
export const EVENT_TOPICS = {
  "event.state": "state",
  "event.level": "level",
  "event.result": "result",
  "event.models": "models",
  "event.devices": "devices",
};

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
};

/** The values of each enum this protocol version knows. Later minor versions may send others (ADR 0010). */
export const ENUMS = {
  Backend: ["cpu","vulkan"],
  BackendChoice: ["auto","cpu","gpu"],
  CopyVariant: ["final","raw"],
  ErrorCode: ["protocol_too_old","protocol_too_new","busy","session_not_found","target_not_found","sink_unavailable","error_model","no_result","clipboard_unavailable","model_not_found","invalid_config"],
  ModelProgressState: ["downloading","verifying","installed","failed","cancelled"],
  Need: ["model"],
  NoteCode: ["joined_lines","mic_lost","device_fallback","unconfirmed","gpu_fallback"],
  OutcomeCode: ["inserted","returned","copied","fallback_copied","kept","no_speech","cancelled","error_no_mic","error_mic","error_model","error_internal"],
  Reason: ["target_gone","insert_failed","too_large","clipboard_unavailable"],
  SessionState: ["starting","recording","transcribing","delivering"],
  Sink: ["return","clipboard","herdr-terminal"],
  Topic: ["state","level","result","models","devices"],
};
