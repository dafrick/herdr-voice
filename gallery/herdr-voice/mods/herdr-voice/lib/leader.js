// Which copy acts on a command (design 11, task 7.7). herdr delivers `herdr-voice.<command>` to every shown copy of
// the mod: the mic, a hidden copy for "Skip, use the key", a copy in another window. They agree through the mod's
// shared state, in this order:
//
// 1. A dictation is under way: the copy that started it acts on toggle and cancel (it alone knows the session and
//    its target), as long as its owner lease (`herdr-voice.owner`) is fresh.
// 2. Otherwise the copy in the window that has the focus acts (herdr's `window().active`), so the key works in the
//    window the person is in; among several copies in that window, the one holding the leader lease, else the
//    lowest id. A copy records a change of its window's focus at once (from render and at every claim).
// 3. Otherwise (no copy's window is active, e.g. a command from `herdr-app do`) the leader acts: a lease in
//    `herdr-voice.leader` that the copy holding it renews on a heartbeat while it runs.
//
// Every copy beats every HEARTBEAT_MS while it runs: it records whether its window is active (`herdr-voice.copies`)
// and renews the leases it holds. A copy that is gone stops beating, so its leases and entry run out after LEASE_MS
// and another copy takes over. Copies run on herdr's one script thread, so the first copy to handle a command has
// taken or renewed its lease before the next one looks.
//
// The listener (main.js), a kept window that answers where no mic runs, has an entry too, marked `listener`: it never
// acts as a copy of the mic, but its focused window counts as "another copy's window has the focus", so a mic in
// another window yields to it (re-review of #159).
//
// No herdr imports: `get`, `set`, `now`, `active` and `busy` come in, so Node tests it (tests/unit/leader.test.ts).

export const LEADER_KEY = "herdr-voice.leader";
export const OWNER_KEY = "herdr-voice.owner";
export const COPIES_KEY = "herdr-voice.copies";
/** How long a lease or a copy's entry lasts without a heartbeat. */
export const LEASE_MS = 15_000;
/** How often a running copy beats: well inside the lease, so a live copy never loses it. */
export const HEARTBEAT_MS = 5_000;

/**
 * While setup shows its practice step it holds the toggle key (shared `{until, armed}`, renewed by setup). Armed,
 * the key and a click on the mic start and finish a practice dictation; not armed, they do nothing.
 */
export const PRACTICE_KEY = "herdr-voice.practice";
/** The practice dictation the mic started, `{id}`, so setup follows it on its own connection. */
export const PRACTICE_SESSION_KEY = "herdr-voice.practice-session";
/** How long the practice hold lasts without renewal; the popup renews it on its heartbeat. */
export const PRACTICE_MS = 15_000;

const fresh = (lease, t) => Boolean(lease && typeof lease.until === "number" && lease.until > t);

export class Leader {
  /**
   * `get(key)` and `set(key, value)` are herdr's `shared` and `setShared`; `now()` the time in ms; `active()`
   * whether this copy's window has the focus (`window()?.active`); `busy()` whether this copy has a dictation under
   * way (asked to start, or listed by Earful).
   */
  constructor({ id, get, set, now = () => Date.now(), active = () => false, busy = () => false, listener = false }) {
    this.id = id;
    /** The listener's entry (main.js Listener): marked, so it is never taken for a copy of the mic. */
    this.listener = listener;
    this.get = get;
    this.set = set;
    this.now = now;
    this.active = active;
    this.busy = busy;
    /** The fresh owner lease own() replaced: another copy's dictation, for otherOwnerFresh. */
    this.displaced = null;
  }

  /** Whether this copy acts on a toggle or cancel now; takes or renews what it needs when it does. */
  claim() {
    const t = this.now();
    const owner = this.get(OWNER_KEY);
    if (fresh(owner, t)) {
      if (owner.id !== this.id) return false;
      this.set(OWNER_KEY, { id: this.id, until: t + LEASE_MS });
      return true;
    }
    return this.claimIdle();
  }

  /**
   * With no dictation under way (or a command not about one): exactly one copy acts. Among copies whose window has
   * the focus, a fresh leader lease held by one of them decides, else the lowest copy id; with no focused window,
   * the leader. This copy's own entry is refreshed first, so it never acts on a focus that has moved.
   */
  claimIdle() {
    const t = this.now();
    const active = this.sync();
    const copies = this.get(COPIES_KEY) ?? {};
    const focused = Object.entries(copies).filter(([, c]) => c?.active && fresh(c, t));
    // Copies of the mic in a focused window; a focused listener only keeps copies in other windows from acting.
    const focusedIds = focused.filter(([, c]) => !c.listener).map(([id]) => id);
    const listenerFocused = focused.some(([id, c]) => c.listener && id !== this.id);
    const lease = this.get(LEADER_KEY);
    const leaseOther = fresh(lease, t) && lease.id !== this.id;
    if (active) {
      if (leaseOther && focusedIds.includes(lease.id)) return false;
      if (!(fresh(lease, t) && lease.id === this.id) && [...focusedIds].sort()[0] !== this.id) return false;
    } else {
      // Another copy's window has the focus: it acts.
      if (focusedIds.some((id) => id !== this.id) || listenerFocused) return false;
      if (leaseOther) return false;
    }
    this.set(LEADER_KEY, { id: this.id, until: t + LEASE_MS });
    return true;
  }

  /**
   * Records at once whether this copy's window has the focus, when that changed (called from render, which herdr
   * runs when the focus moves, and before every claim). Returns the value.
   */
  sync() {
    const t = this.now();
    const active = Boolean(this.active());
    const copies = this.get(COPIES_KEY) ?? {};
    const mine = copies[this.id];
    if (!mine || mine.active !== active || !fresh(mine, t)) this.set(COPIES_KEY, { ...copies, [this.id]: this.entry(active, t) });
    return active;
  }

  /** Whether some copy owns a dictation now (its owner lease is fresh). */
  ownerFresh() {
    return fresh(this.get(OWNER_KEY), this.now());
  }

  /**
   * Whether another copy owns a dictation now: a fresh owner lease not this copy's, or the one this copy's own()
   * replaced while it was still fresh. A press owns its attempt before it connects (main.js toggle), so its own
   * lease must not keep it from finishing a dictation whose copy is gone (review of #76).
   */
  otherOwnerFresh() {
    const t = this.now();
    const owner = this.get(OWNER_KEY);
    if (fresh(owner, t) && owner.id !== this.id) return true;
    return Boolean(this.displaced && fresh(this.displaced, t));
  }

  /** This copy started a dictation: it owns the session until it ends. */
  own() {
    const t = this.now();
    const owner = this.get(OWNER_KEY);
    if (fresh(owner, t) && owner.id !== this.id) this.displaced = owner;
    this.set(OWNER_KEY, { id: this.id, until: t + LEASE_MS });
  }

  /** The dictation this copy started has ended. */
  disown() {
    this.displaced = null;
    if (this.get(OWNER_KEY)?.id === this.id) this.set(OWNER_KEY, null);
  }

  /**
   * The heartbeat, every HEARTBEAT_MS while the copy runs: renews its entry (only when it changed or would run out
   * before the next beats, so shared state is not rewritten needlessly) and the leases it holds.
   */
  beat() {
    const t = this.now();
    const active = Boolean(this.active());
    const copies = this.get(COPIES_KEY) ?? {};
    const mine = copies[this.id];
    const live = Object.fromEntries(Object.entries(copies).filter(([, c]) => fresh(c, t)));
    const stale = Object.keys(live).length !== Object.keys(copies).length;
    if (!mine || mine.active !== active || mine.until - t < 2 * HEARTBEAT_MS || stale) {
      this.set(COPIES_KEY, { ...live, [this.id]: this.entry(active, t) });
    }
    if (this.get(LEADER_KEY)?.id === this.id) this.set(LEADER_KEY, { id: this.id, until: t + LEASE_MS });
    if (this.busy()) this.own();
    else this.disown();
  }

  /** This copy's entry in COPIES_KEY at `t`. */
  entry(active, t) {
    return this.listener ? { active, listener: true, until: t + LEASE_MS } : { active, until: t + LEASE_MS };
  }

  /** The copy closes: give up its leases and entry, so another copy acts at once. */
  release() {
    if (this.get(LEADER_KEY)?.id === this.id) this.set(LEADER_KEY, null);
    this.disown();
    const copies = { ...(this.get(COPIES_KEY) ?? {}) };
    if (this.id in copies) {
      delete copies[this.id];
      this.set(COPIES_KEY, copies);
    }
  }
}

/** Setup's hold on the toggle key now: `{armed}`, or null when setup holds nothing. */
export function practiceHold(get, now = Date.now()) {
  const hold = get(PRACTICE_KEY);
  return fresh(hold, now) ? { armed: hold.armed === true } : null;
}

/**
 * The result and settings popup while it is open, `{id, until}`: "Voice: settings" chosen again closes it rather
 * than opening a second one. A lease the popup renews on its heartbeat, so one a crash left behind runs out.
 */
export const POPUP_OPEN_KEY = "herdr-voice.popup-open";
const POPUP_LEASE_MS = 4 * HEARTBEAT_MS;

/** The lease the popup `id` writes at `now`, and renews when less than half of it is left. */
export function popupLease(id, now = Date.now()) {
  return { id, until: now + POPUP_LEASE_MS };
}

/** Whether the popup's lease `lease` should be renewed at `now`. */
export function popupLeaseLow(lease, now = Date.now()) {
  return !fresh(lease, now) || lease.until - now < POPUP_LEASE_MS / 2;
}

/** The overlay id of the open result and settings popup, or null. */
export function openPopupId(get, now = Date.now()) {
  const lease = get(POPUP_OPEN_KEY);
  return fresh(lease, now) && typeof lease.id === "string" ? lease.id : null;
}

/**
 * Whether some copy of the mod runs, so a command such as `toggle` reaches one: the mic, the key-only copy, or on
 * "Herdr" the mod's window (main.js ToastMic); never the listener. Entries a crash left behind run out. `active`: only a copy in the
 * focused window.
 */
export function copyRuns(get, now = Date.now(), { active = false } = {}) {
  return Object.values(get(COPIES_KEY) ?? {}).some((c) => fresh(c, now) && !c.listener && (!active || c.active === true));
}

/**
 * Whether the listener (main.js) leaves a command to a copy of the mic, as claimIdle picks the copy that acts: a copy
 * whose herdr window has the focus answers; with the listener's own window focused and no copy there, the listener
 * answers, never a mic in another window (the review of #159); with no window focused (`herdr-app do`), any copy that
 * runs answers.
 */
export function copyAnswers(get, now = Date.now(), { ownActive = false } = {}) {
  if (copyRuns(get, now, { active: true })) return true;
  return !ownActive && copyRuns(get, now);
}

/** A copy's id: random enough to tell copies apart. */
export function copyId() {
  return `c-${Math.random().toString(36).slice(2, 10)}`;
}
