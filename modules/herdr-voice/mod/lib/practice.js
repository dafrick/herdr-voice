// The practice dictation that ends setup (spec "Guided first dictation", design 15): a real dictation with sink
// `return`, so nothing is typed anywhere, coached as each state of the control appears. Plain functions, tested in
// Node (tests/unit/practice.test.ts).

/** What the person reads aloud. */
export const SENTENCE = "Open the settings file and add a test for the parser.";

/** A level at or below this counts as silence (Earful's levels are 0..1 on a scale from -60 dBFS). */
export const FLOOR = 0.05;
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

/**
 * The microphone list of "We can't hear you": "System default" (naming the default) and each device, with its live
 * levels from the latest `event.devices` (`test`), why it can't be tested, and whether it hears anything now.
 * `{id, label, levels: number[] | null, detail: string | null, heard}`; `id` is what the config's `device` takes.
 */
export function deviceRows(devices, test) {
  const live = new Map((test?.devices ?? []).map((d) => [d.name, d]));
  const fallback = (devices ?? []).find((d) => d.default);
  const row = (id, label, name) => {
    const l = name === undefined ? undefined : live.get(name);
    const levels = Array.isArray(l?.levels) && !l.detail ? l.levels : null;
    return { id, label, levels, detail: l?.detail ?? null, heard: Boolean(levels?.some((v) => v > FLOOR)) };
  };
  return [
    row("system", fallback ? `System default (${fallback.name})` : "System default", fallback?.name),
    ...(devices ?? []).map((d) => row(d.name, d.name, d.name)),
  ];
}
