// The protocol values the mod names in its code, each taken from the tables generated from Earful's schema
// (protocol.js, `just mod-protocol-gen`). Looking one up that the schema does not have throws when this module
// loads, so a value renamed or removed in the schema fails the mod's tests and `herdr-app check`
// (`mod-protocol-check` then fails until protocol.js is regenerated).
//
// Plain JavaScript without herdr imports, so Node tests it (tests/unit/known.test.ts).
import { ENUMS, EVENT_TOPICS } from "./protocol.js";

/** `{value: value}` for each of `values`, which must all be values of the schema enum `name`. */
export function known(name, values) {
  const all = ENUMS[name];
  if (!all) throw new Error(`the Earful schema has no enum ${name}`);
  const missing = values.filter((v) => !all.includes(v));
  if (missing.length) throw new Error(`the Earful schema's ${name} has no ${missing.join(", ")}`);
  return Object.fromEntries(values.map((v) => [v, v]));
}

/** `{event: event}` for each event name, which must be an event of the schema. */
export function knownEvents(names) {
  const missing = names.filter((n) => !(n in EVENT_TOPICS));
  if (missing.length) throw new Error(`the Earful schema has no event ${missing.join(", ")}`);
  return Object.fromEntries(names.map((n) => [n, n]));
}

export const OUTCOME = known("OutcomeCode", [
  "inserted",
  "returned",
  "copied",
  "fallback_copied",
  "kept",
  "no_speech",
  "cancelled",
  "error_no_mic",
  "error_mic",
  "error_model",
]);
export const NOTE = known("NoteCode", ["joined_lines", "device_fallback", "mic_lost", "gpu_fallback"]);
export const REASON = known("Reason", ["target_gone", "insert_failed", "too_large", "clipboard_unavailable"]);
export const STATE = known("SessionState", ["starting", "recording"]);
export const NEED = known("Need", ["model"]);
export const SINK = known("Sink", ["herdr-terminal", "return"]);
export const ERROR = known("ErrorCode", [
  "protocol_too_old",
  "protocol_too_new",
  "busy",
  "session_not_found",
  "target_not_found",
  "sink_unavailable",
  "error_model",
  "no_result",
  "clipboard_unavailable",
  "invalid_config",
]);
export const EVENT = knownEvents(["event.state", "event.level", "event.result", "event.models", "event.devices"]);
/** The topic of each event the mod follows, from the schema. */
export const TOPIC = {
  state: EVENT_TOPICS[EVENT["event.state"]],
  level: EVENT_TOPICS[EVENT["event.level"]],
  result: EVENT_TOPICS[EVENT["event.result"]],
  models: EVENT_TOPICS[EVENT["event.models"]],
  devices: EVENT_TOPICS[EVENT["event.devices"]],
};
