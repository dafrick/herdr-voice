// What the inline mic shows (herdr-app-ui spec, design 11 and 12), as plain data: the state the mod keeps, how
// Earful's state and outcomes change it, and the view model `view()` derives for the control to draw. No herdr
// or gpui calls here, so its tests run in Node (tests/unit/control.test.ts).
//
// Sizes: minimal (an icon), small (an icon and a word or two), expanded (× meter ■) and note (one line of text and
// at most one action). Timed forms (the check mark, "Discarded", notes, busy) carry `ms`; the mod schedules their
// end with a timer, or, in journeys, holds them until the journey releases them.

import { NEED, NOTE, OUTCOME, STATE } from "./known.js";
import { CONNECTION_CLOSED } from "./rpc.js";

/** How long timed forms stay, in ms (spec: check about 2 s, Discarded about 1.5 s, notes about 6 s). */
/** What the control says while a finish or cancel waits for the mic's connection to be made again (#69 review). */
const RECONNECTING = "Reconnecting to Earful…";

export const DURATION = { inserted: 2000, discarded: 1500, note: 6000, busy: 4000, notice: 10000, hoverGrace: 2000 };

/** The last seconds of a recording that show a countdown. */
export const COUNTDOWN_MS = 30_000;

/** Bars in the level meter: Earful sends 8 levels per `event.level`. */
export const BARS = 8;

/**
 * Sizes in px (the canvas): minimal 40 (an icon), small 110–200 (an icon and a word or two, growing with the
 * text), expanded 200 (× meter ■; the countdown adds to it), notes as wide as their one line and action.
 */
export const SIZE = { minimal: 40, height: 32, smallMin: 110, smallMax: 200, expanded: 200, countdown: 32 };

/** The size of the control's words (spec "Readable words on the control"). */
export const TEXT_PX = 14;

/** A rough width of `text` in the UI font, for animating the control's width to fit its words. */
export function textWidth(text, px = TEXT_PX) {
  return Math.ceil(String(text).length * px * 0.53);
}

/** The small size's width besides its words: padding, the icon and its gap, and × (`cancel`). */
function smallChrome(cancel) {
  return 12 + 18 + 6 + (cancel ? 28 : 0) + 12;
}

/** `text` cut with "…" so its rough width (textWidth) is at most `px`. */
export function fitText(text, px) {
  const s = String(text);
  if (textWidth(s) <= px) return s;
  let n = s.length - 1;
  while (n > 0 && textWidth(`${s.slice(0, n)}…`) > px) n--;
  return `${s.slice(0, n).trimEnd()}…`;
}

/**
 * How long a cancel of our dictation this copy did not ask for waits before it shows "Discarded": Earful stopping
 * cancels the dictation and closes the connection within it, which loses the dictation instead (design 22).
 */
export const UNCONFIRMED_CANCEL_MS = 800;

/**
 * After `control.applyState`: for a cancel this copy did not ask for, `after(ms, fn)` waits UNCONFIRMED_CANCEL_MS
 * and then `show(form, ...args)` gets "Discarded", unless the connection closed or a new attempt began meanwhile.
 */
export function awaitCancel(control, { after, show }) {
  const id = control.unconfirmedCancel;
  if (!id) return;
  after(UNCONFIRMED_CANCEL_MS, (...args) => {
    const discarded = control.confirmCancel(id);
    if (discarded) show(discarded, ...args);
  });
}

/** Splits a herdr terminal address (`t3`, or `vps/t7` on a joined machine) into an Earful target. */
export function targetOf(terminal) {
  const i = terminal.lastIndexOf("/");
  return i < 0 ? { terminal } : { machine: terminal.slice(0, i), terminal: terminal.slice(i + 1) };
}

/**
 * The timed form for an outcome of our own dictation, or null when the control simply returns to the mic.
 * `{kind, text?, level?, action?, badge?, delivered?}`; `action` is `{label, command}` with command `insert`
 * (deliver the kept result to the focused terminal), `show` (open the popup) or `microphone` (open the popup at
 * the microphone). `delivered` marks a successful insert: the control may note it, herdr's notifications never do
 * (spec "Notifications in the control"). `device` is the microphone the session used, for `device_fallback`.
 * Unknown codes and reasons from later protocol versions get a plain message (ADR 0010).
 */
export function outcomeForm(outcome, device) {
  const code = outcome?.code;
  const notes = (outcome?.notes ?? []).map((n) => n.code);
  // isolate-speech-engine design 9: the GPU engine crashed and Earful moved to the CPU, which "Run on" can undo. Said
  // on the outcome that carries it, before the others, unless the dictation failed (that comes first; the popup
  // explains the switch).
  const failed = typeof code !== "string" || code.startsWith("error_") || !Object.values(OUTCOME).includes(code);
  if (notes.includes(NOTE.gpu_fallback) && !failed && code !== OUTCOME.cancelled) {
    const delivered = code === OUTCOME.inserted || code === OUTCOME.returned || code === OUTCOME.copied;
    return { kind: "note", level: "warning", text: "GPU crashed · now on CPU", action: { label: "Settings", command: "settings" }, ...(delivered ? { delivered: true } : {}) };
  }
  switch (code) {
    case OUTCOME.inserted:
    case OUTCOME.returned:
    case OUTCOME.copied:
      // Spec "Picked device missing": the control notes the default it used.
      if (notes.includes(NOTE.device_fallback)) {
        return { kind: "note", level: "info", text: `Using ${device || "the default microphone"}`, action: { label: "Change", command: "microphone" }, delivered: true };
      }
      // Spec "Lines joined": the one successful insert the control notes.
      if (notes.includes(NOTE.joined_lines)) return { kind: "note", level: "info", text: "Joined into one line", delivered: true };
      return { kind: "inserted", delivered: true };
    case OUTCOME.cancelled:
      return { kind: "discarded" };
    case OUTCOME.no_speech:
      // The microphone went away before anything was said: not the person's fault (rc.1 UX trial).
      if (notes.includes(NOTE.mic_lost)) {
        return { kind: "note", level: "warning", text: "Lost the microphone", action: { label: "Choose microphone", command: "microphone" } };
      }
      return { kind: "note", level: "info", text: "Didn't hear anything" };
    case OUTCOME.fallback_copied:
      // The same words for every reason (ADR 0012: the reason is shown on request, in the popup).
      return { kind: "note", level: "warning", text: "Copied to clipboard", action: { label: "Insert", command: "insert" } };
    case OUTCOME.kept:
      return { kind: "note", level: "warning", text: "Couldn't copy · text kept", action: { label: "Show", command: "show" }, badge: "kept" };
    case OUTCOME.error_no_mic:
      return { kind: "nomic", level: "warning", text: "No microphone found", action: { label: "Choose microphone", command: "microphone" } };
    case OUTCOME.error_mic:
      return {
        kind: "note",
        level: "error",
        text: outcome.detail ? `Couldn't use ${outcome.detail}` : "Couldn't use the microphone",
        action: { label: "Choose microphone", command: "microphone" },
        badge: "error",
      };
    case OUTCOME.error_model:
      return { kind: "note", level: "error", text: "Couldn't transcribe", action: { label: "Show", command: "show" }, badge: "error", failure: failureText("Couldn't transcribe", outcome.detail) };
    default:
      return { kind: "note", level: "error", text: "Dictation failed", action: { label: "Show", command: "show" }, badge: "error", failure: failureText("Dictation failed", outcome.detail) };
  }
}

/** The most of Earful's detail the popup shows, so its buttons stay in view. */
const FAILURE_MAX = 300;

/** Characters that hide or reorder text (bidi controls, zero-width marks, soft hyphen, BOM): never shown. */
const HIDDEN = /[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/**
 * What Show puts in the popup for a failure (#243, isolate-speech-engine design 10a): the note's words, and Earful's
 * detail as one sentence on one line, or that Earful gave no reason.
 */
export function failureText(what, detail) {
  const line =
    typeof detail === "string"
      ? detail
          .replace(/[\r\n\t]+/g, " ")
          .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
          .replace(HIDDEN, "")
          .trim()
      : "";
  if (!line) return { title: what, detail: "Earful gave no reason." };
  let sentence = line[0].toUpperCase() + line.slice(1);
  if (!/[.!?]$/.test(sentence)) sentence = `${sentence}.`;
  if (sentence.length > FAILURE_MAX) sentence = `${[...sentence].slice(0, FAILURE_MAX - 1).join("").trimEnd()}…`;
  return { title: what, detail: sentence };
}

/**
 * What Show puts in the popup when dictation could not start: Earful's detail, or what happened in plain words.
 * Never the mod's own error text, which is written for developers.
 */
export function startFailure(e) {
  const title = "Couldn't start dictation";
  const detail = e?.data?.detail;
  if (typeof detail === "string" && detail.trim()) return failureText(title, detail);
  if (e?.name === "TimeoutError") return { title, detail: "Earful didn't answer." };
  if (e?.name === "EarfulError" && e.code === CONNECTION_CLOSED) return { title, detail: "The connection to Earful closed." };
  if (e?.name === "ConnectError") return { title, detail: "Couldn't reach Earful." };
  return { title, detail: "Earful gave no reason." };
}

/**
 * Whether a copy without the mic (`props.hidden`: removed, or skipped in setup) draws `view`: everything but the
 * resting mic, so the control appears at the mic's spot while it has something to say (spec "Control without the
 * mic"). `practice`: setup's practice is under way, or setup waits for it.
 */
export function drawnWhenHidden(view, { practice = false } = {}) {
  // Setup's practice (key only) has its own bars and says how it ended (review of #46).
  if (practice) return false;
  return view.kind !== "mic" && view.kind !== "nomic";
}

/**
 * The form a copy without the mic shows for `form`: the crossed-out mic is a resting form, which such a copy does
 * not draw, so "No microphone found" becomes a note with its action.
 */
export function hiddenForm(form) {
  if (form?.kind !== "nomic") return form;
  return { kind: "note", level: form.level ?? "warning", text: form.text, action: form.action, ...(form.practice ? { practice: true } : {}) };
}

/** Where the mod remembers the one-time notices it showed: `{<layout name>: <notice>}` in shared state. */
export const NOTICES_KEY = "herdr-voice.notices";

/**
 * The one-time notice of a hidden copy placed for `notice` (placement.js NOTICE), as a timed form: what happened, that
 * the key still dictates, and the action the person most likely wants (design 24). After a layout switch they lost
 * the mic without asking, so the button adds it to this layout. After "Remove the mic" or "Skip, use the key" they
 * chose to go without it, so adding it straight back would undo their choice: the button opens the settings, where
 * "Add the mic" is. Null for anything else.
 */
export function noticeForm(notice) {
  const settings = { label: "Settings", command: "settings" };
  const forms = {
    switched: {
      text: "This layout has no mic · the key still dictates",
      action: { label: "Add the mic", command: "add-mic" },
      // The spot was added without asking: the way out of it (OPT_OUT_KEY, lib/placement.js leaveOut).
      second: { label: "Not here", command: "not-here" },
    },
    removed: { text: "Mic removed · the key still dictates", action: settings },
    skipped: { text: "No mic · the key dictates", action: settings },
  };
  const form = forms[notice];
  return form ? { kind: "note", level: "info", ...form, ms: DURATION.notice, notice } : null;
}

/**
 * How long a notification on "Herdr" may stay (review of #76, 5). The mod closes each one when the control shows
 * something else, so this only bounds one a copy left behind (it crashed, or the mod reloaded): a result or a note
 * as long as its form, a dictation as long as it may record, and `TOAST_SLACK_MS` more; Starting `TOAST_START_MS`.
 */
export const TOAST_SLACK_MS = 2_000;
export const TOAST_START_MS = 60_000;

/**
 * herdr's "Herdr" (`main`) takes no slot (lib/placement.js keepSlot), so there the control is herdr notifications
 * (design 24): `view` (Control.view as the hovered mic, drawn as a copy without the mic draws it) as one
 * notification, or null for none. `key` changes only when the words do, so the meter and the countdown, which a
 * notification cannot show, post nothing new. `click`: "cancel" (the mic's ×), "act" (the note's button) or
 * "settings" (after an insert: the settings, which offer "Add the mic"); none when the state can't be cancelled.
 * `ms`: the form's time; `limitMs`: the recording's limit.
 */
export function toastFor(view, { ms, limitMs = 300_000 } = {}) {
  const toast = (key, title, timeout, extra = {}) => ({ key, title, ...extra, level: extra.level ?? "info", timeout });
  const ongoing = limitMs + TOAST_SLACK_MS;
  const ended = (kind) => (ms ?? DURATION[kind] ?? DURATION.note) + TOAST_SLACK_MS;
  const cancel = (can) => (can ? { body: "Click to cancel", click: "cancel" } : {});
  switch (view?.kind) {
    case "starting":
      // Before Earful has answered too: the cancel waits for the session (Control.cancelStart).
      return toast(`starting:${view.text}`, view.text, TOAST_START_MS, cancel(!view.cancelled));
    case "recording":
      return toast("recording", "Recording", ongoing, { body: "Press the key again to finish · click to cancel", click: "cancel" });
    case "transcribing":
      return toast(`transcribing:${view.text}`, view.text, ongoing, cancel(view.cancel === true));
    case "busy":
      return toast(`busy:${view.text}`, view.text, ended("busy"), cancel(true));
    case "discarded":
      return toast("discarded", "Discarded", ended("discarded"));
    case "inserted":
      return toast("inserted", "Inserted", ended("inserted"), { body: "This layout has no mic · click to add it", level: "success", click: "settings" });
    case "note":
      return toast(`note:${view.text}:${view.action?.label ?? ""}`, view.text, ended("note"), { level: view.level, ...(view.action ? { body: `Click: ${view.action.label}`, click: "act" } : {}) });
    default:
      return null;
  }
}

/**
 * The command a notification's `click` runs. Cancel and a note's button name the notification (`token`), so the
 * toast mic acts only on the one it shows now (`toastClick`): an older one, or one a crashed copy left, does
 * nothing (review of #76, 5). "settings" is "Voice: settings", never the palette's start (review of #76, 1).
 */
export function toastAction(click, token) {
  if (click === "settings") return { name: "herdr-voice.popup" };
  return { name: `herdr-voice.toast:${token}:${click}` };
}

/** The click of `command` (`toast:<token>:<click>`, herdr-voice's part of it) if it is the notification `token`'s. */
export function toastClick(command, token) {
  const m = /^toast:([^:]+):(cancel|act)$/.exec(String(command));
  return m && token && m[1] === token ? m[2] : null;
}

/** "Voice: press the message's button" when no message with a button shows. */
export const NO_MESSAGE = { kind: "note", level: "info", text: "No message with a button" };

/**
 * Whether a hidden copy shows its notice (`props.notice`) now: not yet shown in this layout (`seen`, NOTICES_KEY),
 * setup has ended, and nothing else has the person's attention (the popup or setup open, a dictation, another form).
 */
export function noticeDue(notice, { layout, seen, setupDone, popupOpen, busy }) {
  if (!noticeForm(notice) || !layout || !setupDone || popupOpen || busy) return false;
  return (seen ?? {})[layout] !== notice;
}

/**
 * Whether `session` is an orphan this copy should finish: started by this mod (`client`, the hello name) in a copy
 * that no longer owns it (no fresh owner lease, lib/leader.js). Another app's dictation is never one.
 */
export function orphaned(session, { client, ownerFresh }) {
  return Boolean(session) && session.owner === client && !ownerFresh;
}

/** The mod's state of the control. Mutated by the methods below; `view()` reads it. */
export class Control {
  constructor() {
    /** A finish or cancel waits for the connection to be made again after a drop (main.js stop). */
    this.waiting = false;
    /**
     * Earful cannot be used yet: `{need: "install" | "update", message, fromService?}`, or null. `fromService`: the
     * running service refused us (a protocol mismatch), which looking at the disk again cannot settle.
     */
    this.setup = null;
    /** A press is looking for Earful again (`lookAgain`): other presses wait for it. */
    this.looking = false;
    /** Sessions from the last `event.state`. */
    this.sessions = [];
    /** The dictation this copy started: `{id, terminal}`. */
    this.mine = null;
    /** A start that has not been answered yet: `{terminal}`. */
    this.starting = null;
    /** The latest levels of our recording. */
    this.levels = new Array(BARS).fill(0);
    /** The timed form shown now, `{id, kind, ms, text?, level?, action?}`, or null. */
    this.form = null;
    /** A dot on the minimal mic: `setup`, `kept` or `error`. */
    this.badge = null;
    /** The last start found no input device: show the crossed-out mic until the next attempt. */
    this.noMic = false;
    /** Earful reported `needs: ["model"]`: the setup badge until a model is installed (spec "Earful setup"). */
    this.needsModel = false;
    this.nextForm = 1;
    /** Outcome ids already shown, so a repeated `event.state` does not show one twice. */
    this.shownOutcome = null;
    /** The last outcome Earful reported, so a start answered after its session ended still shows it. */
    this.last = null;
    /** The dictation this copy asked Earful to cancel (× or a press while starting). */
    this.cancelling = null;
    /** Our dictation, cancelled before `dictation.start` answered (`cancelStart`). */
    this.startCancelled = null;
    /**
     * A cancel of our dictation this copy did not ask for: Earful stopping (`pkill earful`) cancels it and then
     * closes the connection, so it is a lost dictation if the connection closes next, else "Discarded".
     */
    this.unconfirmedCancel = null;
  }

  /** This copy asks Earful to cancel `id`: its end shows "Discarded" even for a practice (see applyState). */
  cancelRequested(id) {
    this.cancelling = id;
  }

  /** Shows a timed form; returns it, so the caller can schedule its end. */
  show(form) {
    const ms = form.ms ?? DURATION[form.kind] ?? DURATION.note;
    this.form = { ...form, id: this.nextForm++, ms };
    if (form.badge) this.badge = form.badge;
    return this.form;
  }

  /** Ends the timed form `id` (its timer ran out, or a journey released it). */
  expire(id) {
    if (this.form && (id === undefined || this.form.id === id)) this.form = null;
  }

  note(text, level = "info", action) {
    return this.show({ kind: "note", text, level, action });
  }

  /** Our session as Earful last reported it, or null. */
  session() {
    return this.mine ? (this.sessions.find((s) => s.id === this.mine.id) ?? null) : null;
  }

  /** A session someone else started (another app, or another copy of the mod). */
  other() {
    return this.sessions.find((s) => s.id !== this.mine?.id) ?? null;
  }

  /**
   * Whether a press looks for Earful again before it opens setup: Earful may have come since the mic last looked
   * (installed by setup, or by hand). Not for a mismatch of the running service, and not while a press looks.
   */
  lookAgain() {
    return Boolean(this.setup) && !this.setup.fromService && !this.looking;
  }

  /** Whether a press does nothing: a start is under way, or another press is looking for Earful (review of #58). */
  pressIgnored() {
    return Boolean(this.starting) || this.looking;
  }

  /** Whether a dictation of ours is under way (asked to start, or listed by Earful). */
  active() {
    return Boolean(this.starting || this.mine);
  }

  /** A new attempt starts: forget the last no-microphone result and error badge. */
  attempt(terminal) {
    this.noMic = false;
    if (this.badge === "error") this.badge = null;
    this.form = null;
    // A cancel from elsewhere still waiting to show "Discarded" is over: the new dictation is what shows now.
    this.unconfirmedCancel = null;
    this.starting = { terminal };
    this.levels.fill(0);
  }

  /**
   * `dictation.start` answered with `id`; `practice`: setup's practice dictation (sink `return`, no terminal).
   * Returns true when a cancel came while it was unanswered (`cancelStart`): the caller cancels it now.
   */
  started(id, terminal, { practice = false } = {}) {
    const cancelled = this.starting?.cancelled === true;
    this.starting = null;
    this.mine = { id, terminal, ...(practice ? { practice } : {}) };
    if (cancelled) {
      this.cancelling = id;
      this.startCancelled = id;
    }
    return cancelled;
  }

  /**
   * A cancel while the start is unanswered (finding Earful, starting it, `dictation.start`): kept, so the session
   * is cancelled as soon as it has an id (`started`), and never shows recording (review of #76, 3). Returns
   * whether there was such a start.
   */
  cancelStart() {
    if (!this.starting || this.mine) return false;
    this.starting.cancelled = true;
    return true;
  }

  /**
   * Whether a press of the key (`source` "key") in `here`, the focused terminal, is in another pane than our
   * dictation's: then it shows Busy instead of finishing. A click on the mic, and the practice, which has no pane,
   * never are.
   */
  elsewhere(here, source) {
    return Boolean(this.mine && !this.mine.practice && source !== "click" && here && here !== this.mine.terminal);
  }

  /**
   * Takes over a dictation another copy of this mod started and can no longer finish (its owner lease ran out:
   * the copy crashed or closed). From here it is this copy's: its outcome shows here. The text still goes to the
   * dictation's own target (ADR 0012).
   */
  adopt(session) {
    this.starting = null;
    this.mine = { id: session.id, terminal: session.target_label };
  }

  /** `dictation.start` failed; `form` says why (or null to return to the mic). */
  startFailed(form) {
    this.starting = null;
    return form ? this.show(form) : null;
  }

  /**
   * Applies an `event.state` (or `dictation.status`). Returns the timed form to schedule when our dictation ended
   * with it, else null.
   */
  applyState(state) {
    this.sessions = Array.isArray(state?.sessions) ? state.sessions : [];
    this.needsModel = Array.isArray(state?.needs) && state.needs.includes(NEED.model);
    const last = state?.last_outcome ?? null;
    this.last = last;
    if (!this.mine) return null;
    const mine = this.sessions.find((s) => s.id === this.mine.id);
    if (mine) {
      if (mine.device) this.mine.device = mine.device;
      return null;
    }
    if (!last || last.id !== this.mine.id) return null;
    const device = this.mine.device;
    const practice = this.mine.practice;
    this.mine = null;
    if (this.shownOutcome === last.id) return null;
    this.shownOutcome = last.id;
    // Setup stopped its practice (it can't hear you, Esc, Skip): the person discarded nothing, so the mic says nothing.
    if (practice && last.code === OUTCOME.cancelled && this.cancelling !== last.id) return null;
    if (last.code === OUTCOME.cancelled && this.cancelling !== last.id) {
      this.unconfirmedCancel = last.id;
      return null;
    }
    const form = outcomeForm(last, device);
    // Setup shows how the practice ended; a mic that is not drawn need not notify about it.
    if (practice) form.practice = true;
    if (form.kind === "nomic") {
      // Not a timed form: the crossed-out mic stays until the next attempt. Returned so a copy that is not
      // drawn can notify instead.
      this.noMic = true;
      return form;
    }
    return this.show(form);
  }

  /** The connection stayed open after a cancel this copy did not ask for (`id`): it was a cancel, "Discarded". */
  confirmCancel(id) {
    if (this.unconfirmedCancel !== id) return null;
    this.unconfirmedCancel = null;
    return this.show({ kind: "discarded" });
  }

  /** An `event.level` arrived; returns true when it is for our recording. */
  applyLevel(level) {
    if (!this.mine || level?.id !== this.mine.id || !Array.isArray(level.levels)) return false;
    for (let i = 0; i < BARS; i++) this.levels[i] = Math.max(0, Math.min(1, Number(level.levels[i]) || 0));
    return true;
  }

  /**
   * The connection closed. A dictation of ours was lost with it (ADR 0007): returns the form saying so. `stopped`:
   * whether Earful is known to have stopped (#47 review); else the mic only says it couldn't reach it.
   */
  disconnected({ stopped = true } = {}) {
    this.sessions = [];
    this.waiting = false;
    const lost = this.mine || this.starting || this.unconfirmedCancel;
    this.unconfirmedCancel = null;
    this.mine = null;
    this.starting = null;
    const text = stopped ? "Dictation lost · Earful stopped" : "Dictation lost · Couldn't reach Earful";
    return lost ? this.show({ kind: "note", level: "error", text, badge: "error" }) : null;
  }

  /**
   * What the control shows. `ctx`: `{terminal: boolean}` (a terminal has focus), `hovered`, `label(terminal)`
   * (a short name for a terminal), `visible` (the control is on screen), `practice` (setup waits for the practice).
   * Returns `{size, kind, width, text?, level?, action?, cancel?, finish?, countdown?, badge?, dim?}`.
   */
  view(ctx = {}) {
    const session = this.session();
    const form = this.form;
    if (form?.kind === "busy") return this.formView(form);
    // A finish or cancel waits for the mic to connect again after a drop (#69 review).
    if (this.waiting && (session || this.starting || this.mine)) return { size: "small", kind: "transcribing", text: RECONNECTING, cancel: false, width: this.smallWidth(RECONNECTING, false) };
    if (session || this.starting || this.mine) {
      const state = session?.state ?? STATE.starting;
      // Cancelled before Earful answered: it says so until the session ends, even if it began to record.
      if (this.starting?.cancelled || (this.startCancelled && this.startCancelled === this.mine?.id && (state === STATE.starting || state === STATE.recording))) {
        return { size: "small", kind: "starting", text: "Cancelling", cancel: false, cancelled: true, width: this.smallWidth("Cancelling", false) };
      }
      if (state === STATE.starting) return { size: "small", kind: "starting", text: "Starting", cancel: Boolean(ctx.hovered && session), width: this.smallWidth("Starting", Boolean(ctx.hovered && session)) };
      if (state === STATE.recording) {
        const remaining = session.limit_ms - session.recorded_ms;
        const countdown = remaining <= COUNTDOWN_MS ? Math.max(0, Math.ceil(remaining / 1000)) : null;
        return {
          size: "expanded",
          kind: "recording",
          cancel: true,
          finish: true,
          countdown,
          levels: this.levels.slice(),
          width: SIZE.expanded + (countdown === null ? 0 : SIZE.countdown),
        };
      }
      // transcribing, delivering, and states of later protocol versions (paused, cleaning).
      return { size: "small", kind: "transcribing", text: "Transcribing", cancel: Boolean(ctx.hovered), width: this.smallWidth("Transcribing", Boolean(ctx.hovered)) };
    }
    if (form) return this.formView(form);
    if (this.setup) return { size: "minimal", kind: "mic", badge: "setup", width: SIZE.minimal, dim: false };
    if (this.noMic) return { size: "minimal", kind: "nomic", width: SIZE.minimal };
    if (this.needsModel) return { size: "minimal", kind: "mic", badge: "setup", width: SIZE.minimal, dim: false };
    // While setup waits for the practice, the mic is the thing to click: never dimmed.
    return { size: "minimal", kind: "mic", badge: this.badge, dim: ctx.terminal === false && !ctx.practice, width: SIZE.minimal };
  }

  smallWidth(text, cancel) {
    const fit = smallChrome(cancel) + textWidth(text);
    return Math.max(SIZE.smallMin, Math.min(SIZE.smallMax, fit));
  }

  formView(form) {
    switch (form.kind) {
      case "inserted":
        return { size: "minimal", kind: "inserted", width: SIZE.minimal };
      case "discarded":
        return { size: "small", kind: "discarded", text: "Discarded", width: this.smallWidth("Discarded", false) };
      case "busy": {
        // The pane's name gives way, never the ×: it is the only way to close Busy (review of #46).
        const text = fitText(form.text, SIZE.smallMax - smallChrome(true));
        return { size: "small", kind: "busy", text, cancel: true, width: this.smallWidth(text, true) };
      }
      default: {
        const action = form.action ?? null;
        const second = (action && form.second) || null;
        const button = (b) => (b ? 12 + textWidth(b.label) + 16 : 0);
        const width = Math.max(SIZE.smallMin, 12 + 8 + 8 + textWidth(form.text) + button(action) + button(second) + 12);
        return { size: "note", kind: "note", text: form.text, level: form.level ?? "info", action, ...(second ? { second } : {}), width };
      }
    }
  }
}
