// One copy acts on commands (design 11, task 7.7). herdr delivers `herdr-voice.<command>` to every shown copy of
// the mod: the mic, a hidden copy for "Skip, use the key", a copy in another window. Copies agree on a leader
// through the mod's shared state: a lease `{id, until}` that the leader renews each time it acts. A copy acts when
// the lease is its own or has run out, and takes it then; the others ignore the command. Copies run on herdr's
// one script thread, so the first copy to handle a command takes the lease before the next one looks.
//
// No herdr imports: `get`, `set` and `now` come in, so Node tests it (tests/unit/leader.test.ts).

export const LEADER_KEY = "herdr-voice.leader";
/** How long a lease lasts without being renewed. A copy that went away loses the lead after this. */
export const LEASE_MS = 15_000;

/** While setup's practice dictation runs, the popup takes the toggle key (shared `{until}`). */
export const PRACTICE_KEY = "herdr-voice.practice";

export class Leader {
  /** `get(key)` and `set(key, value)` are herdr's `shared` and `setShared`; `now()` the time in ms. */
  constructor({ id, get, set, now = () => Date.now() }) {
    this.id = id;
    this.get = get;
    this.set = set;
    this.now = now;
  }

  /** Whether this copy acts on the command now; takes or renews the lease when it does. */
  claim() {
    const lease = this.get(LEADER_KEY);
    const t = this.now();
    if (lease && lease.id !== this.id && typeof lease.until === "number" && lease.until > t) return false;
    this.set(LEADER_KEY, { id: this.id, until: t + LEASE_MS });
    return true;
  }

  /** Gives the lead up (the copy closes), so another copy acts on the next command at once. */
  release() {
    if (this.get(LEADER_KEY)?.id === this.id) this.set(LEADER_KEY, null);
  }
}

/** Whether setup's practice dictation has the toggle key now. */
export function practicing(get, now = Date.now()) {
  const p = get(PRACTICE_KEY);
  return Boolean(p && typeof p.until === "number" && p.until > now);
}

/** A copy's id: random enough to tell copies apart. */
export function copyId() {
  return `c-${Math.random().toString(36).slice(2, 10)}`;
}
