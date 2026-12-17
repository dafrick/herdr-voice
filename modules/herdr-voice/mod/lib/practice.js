// The practice dictation that ends setup (spec "Guided first dictation", design 15): a real dictation with sink
// `return`, so nothing is typed anywhere, coached as each state of the control appears. Plain functions, tested in
// Node (tests/unit/setup.test.ts).
import { FLOOR, takeDevices } from "./devicetest.js";

/** What the person reads aloud. */
export const SENTENCE = "Open the settings file and add a test for the parser.";

/** How long the level may stay at its floor before setup says it can't hear the person. */
export const FLAT_MS = 4000;

/** Follows the levels of a recording and says when they stayed flat for `FLAT_MS`. */
export class FlatWatch {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.since = null;
    this.heard = false;
  }

  /** Feeds one `event.level`; returns true once the recording has been flat for FLAT_MS without any sound. */
  level(levels) {
    const t = this.now();
    if (this.since === null) this.since = t;
    if ((levels ?? []).some((l) => l > FLOOR)) this.heard = true;
    return !this.heard && t - this.since >= FLAT_MS;
  }
}

/** The coaching line for a session state of the practice dictation. */
export function coach(state, key) {
  switch (state) {
    case null:
    case undefined:
      return `Press ${key} and read the sentence aloud.`;
    case "starting":
      return "Starting… wait for the bars before you speak.";
    case "recording":
      return `Speak now. The bars follow your voice. Press ${key} again when you're done.`;
    default:
      return "Transcribing…";
  }
}

/**
 * The model setup offers when the practice text looks wrong (spec "Guided first dictation"): the smallest one
 * larger than `selected`, of the same kind (English-only or not), or null when there is none.
 */
export function largerModel(models, selected) {
  const now = (models ?? []).find((m) => m.id === selected && !m.companion);
  if (!now) return null;
  return (
    models
      .filter((m) => !m.companion && Boolean(m.english_only) === Boolean(now.english_only) && m.size_bytes > now.size_bytes)
      .sort((a, b) => a.size_bytes - b.size_bytes)[0] ?? null
  );
}

/** Whether "We can't hear you" may test the microphones: only while the list is up and setup has not ended. */
export function mayTestDevices(p) {
  return Boolean(p.flat) && p.phase !== "done" && p.phase !== "skipped";
}

/** Takes an `event.devices` of our test into the practice state when it is still wanted; returns whether it was. */
export function acceptDevices(p, levels) {
  return mayTestDevices(p) && takeDevices(p, levels);
}

/**
 * Ends the practice (`done` or `skipped`): the microphone list and its test are forgotten, so a practice that ends
 * afterwards (the cancel coming back) never starts a device test.
 */
export function endPractice(p, how) {
  Object.assign(p, { phase: how, flat: false, test: null, testEnded: false, testId: null, highlight: -1, offer: null, pendingDevice: null });
  return p;
}

/**
 * What a failed model download (`event.models` `failed`, its `detail`) tells the person: `refused` when the server
 * answered but would not give the file (an HTTP error, a file that is not the catalogue's), else `network`. The
 * detail itself (an HTTP status) is for the logs, never the advice.
 */
export function downloadFailure(detail) {
  const refused = /server answered HTTP|refusing to download|does not match its SHA-256|more data than|redirect/i.test(detail ?? "");
  return refused
    ? { cause: "refused", advice: "The download server refused it. Try again later or pick another model." }
    : { cause: "network", advice: "Check your connection and retry." };
}
