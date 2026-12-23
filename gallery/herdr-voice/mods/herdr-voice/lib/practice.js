// The practice dictation that ends setup (spec "Guided first dictation", design 15): a real dictation with sink
// `return`, so nothing is typed anywhere, coached as each state of the control appears. Plain functions, tested in
// Node (tests/unit/setup.test.ts).
import { FLOOR, takeDevices } from "./devicetest.js";
import { PRACTICE_MS } from "./leader.js";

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

/**
 * The coaching line for a session state of the practice dictation. `key`: the toggle key as people read it; `mic`:
 * the mic is on screen (false after "Skip, use the key": the key alone is taught).
 */
export function coach(state, key, { mic = true } = {}) {
  switch (state) {
    case null:
    case undefined:
      return mic ? `Press ${key} or click the mic, then read aloud:` : `Press ${key}, then read aloud:`;
    case "starting":
      return "Starting… wait for the bars before you speak.";
    case "recording":
      return mic
        ? `Speak now: the bars on the mic follow your voice. Press ${key} or click ■ when you're done.`
        : `Speak now: the bars follow your voice. Press ${key} again when you're done.`;
    default:
      return "Transcribing…";
  }
}

/** What setup shows once the practice came back. */
export function heardLine(text) {
  return `I heard: “${text ?? ""}”`;
}

/** The line setup ends on, above its Done. */
export function doneLine(key) {
  return `You're set. Press ${key} in a terminal to dictate.`;
}

/**
 * Whether the key and the mic start and finish a practice dictation now: only while setup waits for them in its
 * window (`window`), not in the setup dialog (the terminal under it would get the text), not while the microphones
 * are listed (the key waits for a pick) and not once the transcript is back (it waits for Done).
 */
export function practiceArmed(p, { window }) {
  return Boolean(window) && (p.phase === "idle" || p.phase === "running") && !p.flat && !p.offer;
}

/**
 * Setup's hold on the toggle key (shared `herdr-voice.practice`, design 21): what this setup view writes there, or
 * undefined to leave it. Every open setup view holds the key, so it never types into the terminal under setup.
 * `mine` is `{by, window, armed}`: the view's id, whether it is setup's window, and whether the key practises now.
 * One view owns the hold: a fresh hold of another view is left alone, unless this is the window taking over from a
 * dialog, so two views never rewrite it in turn (each write redraws every mod). The owner writes only when what it
 * wants changed or the hold would run out before its next heartbeats.
 */
export function nextHold(current, mine, now = Date.now()) {
  const fresh = Boolean(current) && typeof current.until === "number" && current.until > now;
  if (fresh && current.by !== mine.by && (current.window || !mine.window)) return undefined;
  const same = fresh && current.by === mine.by && current.armed === mine.armed && current.window === mine.window;
  if (same && current.until - now > PRACTICE_MS / 2) return undefined;
  return { until: now + PRACTICE_MS, armed: mine.armed, by: mine.by, window: mine.window };
}

/** What a closing setup view writes to the hold: null when it owns it, else undefined (another view's hold stays). */
export function releaseHold(current, by) {
  return current?.by === by ? null : undefined;
}

/**
 * Whether setup should follow the practice dictation the mic named in shared `herdr-voice.practice-session` (`id`):
 * "live" when Earful lists it or a level of it arrived, "ended" when its outcome came already (the id can arrive
 * after the session's own events), else null. Never one setup follows or followed, nor while the microphones are
 * listed or after the practice ended.
 */
export function pickUp(p, id, { sessions = [], last = null, level = null } = {}) {
  if (!id || p.id || id === p.lastId || p.flat || p.phase === "done" || p.phase === "skipped") return null;
  if ((sessions ?? []).some((s) => s.id === id) || level === id) return "live";
  if (last?.id === id) return "ended";
  return null;
}

/** The size of setup's window during the practice, in px. */
export const COACH = { width: 340, height: 270 };

/** The mic as "Add the mic" places it, in px before zoom: its size with its frame, and how far it floats in from the tab node's corner. */
const MIC = { width: 42, height: 44, inset: 12 };
/** What herdr's own layouts leave between the tab node and the window's edge, in px before zoom. */
const LAYOUT_EDGE = 8;
/** The gap between setup's window and the mic, in px before zoom. */
const GAP = 8;
/** From the window's right or bottom edge to the mic's far side. */
const TO_MIC = MIC.inset + LAYOUT_EDGE;

/**
 * Where setup's window goes during the practice and how big it is: `openOverlay`'s `at` (its top left) as `x` and
 * `y`, and its `width` and `height`. It goes at the bottom right of herdr's window, just above where "Add the mic"
 * puts the mic; when there is no room above, left of the mic; when neither has room for the whole window, it shrinks
 * to the larger of the two, so it never covers the mic. herdr tells a mod neither where a floating block is nor how to
 * anchor an overlay to one, so this is worked out from the window's size alone. That size and `at` are window px, but
 * herdr's zoom (`settings().zoom`) scales the overlay's size, the mic and the layout's margins, so this works in px
 * before zoom and multiplies the position back: without that, at a zoom above 1 the window ran off the right edge and
 * over the mic. Null (centred, full size) without a mic or a size.
 */
export function coachAt(viewport, { mic, zoom = 1 }) {
  if (!mic || !viewport?.width || !viewport?.height) return null;
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const view = { width: viewport.width / z, height: viewport.height / z };
  // The room above the mic, right-aligned with it, and the room left of it, bottom-aligned with it.
  const above = { width: Math.min(COACH.width, view.width - TO_MIC), height: view.height - TO_MIC - MIC.height - GAP };
  const beside = { width: view.width - TO_MIC - MIC.width - GAP, height: Math.min(COACH.height, view.height - TO_MIC) };
  const fits = (room) => room.width >= COACH.width && room.height >= COACH.height;
  const area = (room) => Math.max(0, room.width) * Math.max(0, room.height);
  const side = fits(above) || (!fits(beside) && area(above) >= area(beside)) ? "above" : "beside";
  const room = side === "above" ? above : beside;
  const width = Math.max(0, Math.floor(Math.min(COACH.width, room.width)));
  const height = Math.max(0, Math.floor(Math.min(COACH.height, room.height)));
  // Floor: rounding moves the window up and left, away from the mic, never onto it.
  const right = side === "above" ? view.width - TO_MIC : view.width - TO_MIC - MIC.width - GAP;
  const bottom = side === "above" ? view.height - TO_MIC - MIC.height - GAP : view.height - TO_MIC;
  return { x: Math.max(0, Math.floor((right - width) * z)), y: Math.max(0, Math.floor((bottom - height) * z)), width, height };
}

/**
 * The practice session a setup view ends when it closes or setup ends: its own, or, only for the window, the shared
 * one the mic runs (`herdr-voice.practice-session`). A second setup view, opened from the palette meanwhile, never
 * ends the window's practice (review of #45, A). `clear`: whether to clear the shared record.
 */
export function sessionToEnd({ window, own, shared }) {
  const id = own ?? (window ? (shared?.id ?? null) : null);
  return { id, clear: Boolean(shared) && (window || (own != null && shared.id === own)) };
}

/** What setup's window says when a step needs doing before the practice: that step, as its row's title words it. */
export function backLine(title) {
  return `Setup needs a step before you can try it: ${title.charAt(0).toLowerCase()}${title.slice(1)}.`;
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
