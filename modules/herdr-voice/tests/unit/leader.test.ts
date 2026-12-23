// Which copy acts on a command (mod/lib/leader.js, design 11).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { HEARTBEAT_MS, LEADER_KEY, LEASE_MS, Leader, OWNER_KEY, PRACTICE_KEY, practiceHold } from "../../mod/lib/leader.js";

/** Shared state and a clock for several copies. */
function world() {
  const store = new Map<string, unknown>();
  const clock = { t: 1_000 };
  const copy = (id: string, state: { active?: boolean; busy?: boolean; listener?: boolean } = {}) => {
    const leader = new Leader({
      id,
      listener: Boolean(state.listener),
      get: (k: string) => store.get(k),
      set: (k: string, v: unknown) => store.set(k, v),
      now: () => clock.t,
      active: () => Boolean(state.active),
      busy: () => Boolean(state.busy),
    });
    return { leader, state };
  };
  /** Advances the clock by `ms`, beating every live copy on the way. */
  const pass = (ms: number, live: { leader: InstanceType<typeof Leader> }[]) => {
    for (let left = ms; left > 0; left -= HEARTBEAT_MS) {
      clock.t += Math.min(HEARTBEAT_MS, left);
      for (const c of live) c.leader.beat();
    }
  };
  return { store, clock, copy, pass };
}

/** Delivers one command to the copies in order; returns the ids that acted. */
const deliver = (copies: { leader: InstanceType<typeof Leader> }[]) => copies.filter((c) => c.leader.claim()).map((c) => c.leader.id);

test("one copy acts on each command", () => {
  const w = world();
  const a = w.copy("a");
  const b = w.copy("b");
  assert.deepEqual(deliver([a, b]), ["a"]);
  assert.deepEqual(deliver([b, a]), ["a"], "the leader keeps acting whichever copy herdr reaches first");
});

test("a dictation longer than the lease is finished by the copy that started it", () => {
  const w = world();
  const a = w.copy("a");
  const b = w.copy("b");
  assert.deepEqual(deliver([a, b]), ["a"]);
  a.state.busy = true;
  a.leader.own();
  w.pass(LEASE_MS * 4, [a, b]);
  assert.deepEqual(deliver([b, a]), ["a"], "after a minute of speaking the key still reaches a");
  a.state.busy = false;
  w.pass(HEARTBEAT_MS, [a, b]);
  assert.equal(w.store.get(OWNER_KEY), null, "the session ended: a no longer owns one");
});

test("a copy that is gone loses its leases, and another takes over", () => {
  const w = world();
  const a = w.copy("a", { busy: true });
  const b = w.copy("b");
  deliver([a, b]);
  a.leader.own();
  w.pass(LEASE_MS + HEARTBEAT_MS, [b]); // a crashed: no more beats
  assert.deepEqual(deliver([a, b].slice(1)), ["b"]);
  const c = w.copy("c");
  c.leader.claim();
  c.leader.release();
  assert.notEqual((w.store.get(LEADER_KEY) as { id: string } | null)?.id, "c");
});

test("with two windows the copy in the focused window acts while idle", () => {
  const w = world();
  const a = w.copy("a", { active: false });
  const b = w.copy("b", { active: true });
  w.pass(HEARTBEAT_MS, [a, b]);
  assert.deepEqual(deliver([a, b]), ["b"], "b's window has the focus, though a is reached first");
  a.state.active = true;
  b.state.active = false;
  w.pass(HEARTBEAT_MS, [a, b]);
  assert.deepEqual(deliver([b, a]), ["a"], "the focus moved to a's window");
});

test("with no focused window the leader acts", () => {
  const w = world();
  const a = w.copy("a");
  const b = w.copy("b");
  w.pass(HEARTBEAT_MS, [a, b]);
  deliver([a, b]);
  w.pass(LEASE_MS * 2, [a, b]);
  assert.deepEqual(deliver([b, a]), ["a"], "the heartbeat keeps a's lead while it runs");
});

test("the practice hold runs out unless renewed, and says whether the key practises now", () => {
  const w = world();
  const get = (k: string) => w.store.get(k);
  assert.equal(practiceHold(get, w.clock.t), null);
  w.store.set(PRACTICE_KEY, { until: w.clock.t + 10, armed: true });
  assert.deepEqual(practiceHold(get, w.clock.t), { armed: true });
  assert.equal(practiceHold(get, w.clock.t + 11), null);
  // Held but not armed (setup before "Try it", or the microphones listed): the key does nothing.
  w.store.set(PRACTICE_KEY, { until: w.clock.t + 10 });
  assert.deepEqual(practiceHold(get, w.clock.t), { armed: false });
});

test("several copies in the focused window: exactly one acts, every time", () => {
  const w = world();
  const a = w.copy("b-copy", { active: true });
  const b = w.copy("a-copy", { active: true });
  const c = w.copy("c-copy", { active: true });
  w.pass(HEARTBEAT_MS, [a, b, c]);
  for (let i = 0; i < 3; i++) {
    assert.equal(deliver([a, b, c]).length, 1, "one popup, one setup, one note");
    assert.equal(deliver([c, b, a]).length, 1);
  }
  // Without beats, too: copies that have not recorded their focus yet still agree.
  const v = world();
  const x = v.copy("x", { active: true });
  const y = v.copy("y", { active: true });
  assert.equal(deliver([y, x]).length, 1);
});

test("a focus switch is never routed to the window that had it", () => {
  const w = world();
  const a = w.copy("a", { active: true });
  const b = w.copy("b", { active: false });
  w.pass(HEARTBEAT_MS, [a, b]);
  assert.deepEqual(deliver([a, b]), ["a"]);
  // The person clicks b's window and presses the key at once: herdr re-renders b (sync) before the key arrives,
  // and a looks at its own focus when it claims.
  a.state.active = false;
  b.state.active = true;
  b.leader.sync();
  assert.deepEqual(deliver([a, b]), ["b"], "a holds the lease but its window lost the focus");
});

// @ts-expect-error -- the mod is plain JavaScript without types
import { POPUP_OPEN_KEY, openPopupId, popupLease } from "../../mod/lib/leader.js";

test("the open popup's lease: fresh while renewed, absent once it ran out (a crash leaves none behind; review of #51)", () => {
  const store = new Map<string, unknown>();
  const get = (k: string) => store.get(k);
  assert.equal(openPopupId(get, 1_000), null);
  store.set(POPUP_OPEN_KEY, popupLease("o7", 1_000));
  assert.equal(openPopupId(get, 1_000 + HEARTBEAT_MS), "o7");
  assert.equal(openPopupId(get, 1_000 + 10 * HEARTBEAT_MS), null);
  // An id left by an older version (a bare string) counts as absent.
  store.set(POPUP_OPEN_KEY, "o7");
  assert.equal(openPopupId(get, 1_000), null);
});

// @ts-expect-error -- the mod is plain JavaScript without types
import { COPIES_KEY, copyAnswers, copyRuns } from "../../mod/lib/leader.js";

test("whether a copy runs to take the toggle: one with a fresh entry, as on “Herdr” the mod's window (design 24)", () => {
  const w = world();
  const get = (k: string) => w.store.get(k);
  assert.equal(copyRuns(get, w.clock.t), false, "none");
  const a = w.copy("a");
  a.leader.beat();
  assert.equal(copyRuns(get, w.clock.t), true);
  a.leader.release();
  assert.equal(copyRuns(get, w.clock.t), false, "gone when it closes");
  w.store.set(COPIES_KEY, { b: { active: false, until: w.clock.t } });
  assert.equal(copyRuns(get, w.clock.t + 1), false, "a crash leaves none that counts");
});

test("whether a copy runs in the focused window: one in another window does not count (review of #76, 2)", () => {
  const w = world();
  const get = (k: string) => w.store.get(k);
  const elsewhere = w.copy("a", { active: false });
  elsewhere.leader.beat();
  assert.equal(copyRuns(get, w.clock.t), true);
  assert.equal(copyRuns(get, w.clock.t, { active: true }), false);
  const here = w.copy("b", { active: true });
  here.leader.beat();
  assert.equal(copyRuns(get, w.clock.t, { active: true }), true);
});

test("a press that owns its attempt still finds another copy's dictation an orphan (review of #76, 6)", () => {
  const w = world();
  const gone = w.copy("gone");
  gone.leader.own();
  gone.leader.release();
  const press = w.copy("press");
  // The press owns its attempt before it connects (main.js toggle): its own lease is not another copy's.
  press.leader.own();
  assert.equal(press.leader.ownerFresh(), true);
  assert.equal(press.leader.otherOwnerFresh(), false);
  // A copy that still runs and owns the dictation keeps it.
  const w2 = world();
  const owner = w2.copy("owner");
  owner.leader.own();
  const other = w2.copy("other");
  assert.equal(other.leader.otherOwnerFresh(), true);
  // Its press takes the lease for its attempt, but the dictation is still the running copy's.
  other.leader.own();
  assert.equal(other.leader.otherOwnerFresh(), true, "the lease it replaced was fresh");
  other.leader.disown();
  w2.clock.t += LEASE_MS + 1;
  other.leader.own();
  assert.equal(other.leader.otherOwnerFresh(), false, "once that one ran out");
});

test("the listener leaves a command to a mic in the focused window, never to one in another window (review of #159)", () => {
  const now = 10_000;
  const get = (copies: Record<string, unknown>) => (k: string) => (k === COPIES_KEY ? copies : null);
  const focused = { a: { active: true, until: now + LEASE_MS } };
  const elsewhere = { b: { active: false, until: now + LEASE_MS } };
  assert.equal(copyAnswers(get(focused), now, { ownActive: true }), true);
  assert.equal(copyAnswers(get(elsewhere), now, { ownActive: true }), false, "a mic in another window: the listener answers");
  assert.equal(copyAnswers(get(elsewhere), now, { ownActive: false }), true, "no window focused (herdr-app do): the mic answers");
  assert.equal(copyAnswers(get({}), now, { ownActive: false }), false);
  assert.equal(copyAnswers(get({ c: { active: true, until: now - 1 } }), now, { ownActive: true }), false, "a copy that stopped beating");
});

/**
 * What the listener (main.js) does with a command: it syncs its entry, then acts unless a copy of the mic answers
 * (copyAnswers); `ownActive` is its window's focus.
 */
function listenerActs(w: ReturnType<typeof world>, l: { leader: InstanceType<typeof Leader>; state: { active?: boolean } }) {
  l.leader.sync();
  return !copyAnswers((k: string) => w.store.get(k), w.clock.t, { ownActive: Boolean(l.state.active) });
}

test("two herdr windows: a focused “Not here” listener in one, a mic in the other: exactly one acts (re-review of #159)", () => {
  for (const command of ["toggle", "uninstall"]) {
    for (const order of ["listener first", "mic first"]) {
      const w = world();
      const listener = w.copy("a-listener", { active: true, listener: true });
      const mic = w.copy("z-mic", { active: false });
      listener.leader.beat();
      mic.leader.beat();
      const acted: string[] = [];
      const steps = [() => listenerActs(w, listener) && acted.push("listener"), () => mic.leader.claim() && acted.push("mic")];
      if (order === "mic first") steps.reverse();
      for (const step of steps) step();
      assert.deepEqual(acted, ["listener"], `${command}, ${order}: the focused window's listener, never the mic elsewhere`);
    }
  }
});

test("the focus on the mic's window: the mic acts, the listener in the other window stays silent", () => {
  const w = world();
  const listener = w.copy("a-listener", { active: false, listener: true });
  const mic = w.copy("z-mic", { active: true });
  listener.leader.beat();
  mic.leader.beat();
  assert.equal(listenerActs(w, listener), false);
  assert.equal(mic.leader.claim(), true);
});

test("a listener and a mic in the same focused window (setup's mic step): the mic acts, the listener stays silent", () => {
  const w = world();
  const listener = w.copy("a-listener", { active: true, listener: true });
  const mic = w.copy("z-mic", { active: true });
  listener.leader.beat();
  mic.leader.beat();
  assert.equal(listenerActs(w, listener), false);
  assert.equal(mic.leader.claim(), true, "a listener never counts among the copies that act");
});

test("no window focused (herdr-app do): the mic acts; a listener's entry is no mic for copyRuns", () => {
  const w = world();
  const listener = w.copy("a-listener", { listener: true });
  listener.leader.beat();
  assert.equal(copyRuns((k: string) => w.store.get(k), w.clock.t), false);
  const mic = w.copy("z-mic");
  mic.leader.beat();
  assert.equal(listenerActs(w, listener), false);
  assert.equal(mic.leader.claim(), true);
  listener.leader.release();
  assert.ok(!("a-listener" in (w.store.get(COPIES_KEY) as Record<string, unknown>)), "released when it closes");
});
