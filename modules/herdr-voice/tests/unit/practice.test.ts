// The practice that ends setup, made with the real mic and key (mod/lib/practice.js, control.js; herdr-app-ui spec
// "Guided first dictation", "A clear end to setup").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { COACH, coach, coachAt, doneLine, heardLine, nextHold, pickUp, practiceArmed, releaseHold, sessionToEnd, backLine } from "../../mod/lib/practice.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { PRACTICE_MS } from "../../mod/lib/leader.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { Control } from "../../mod/lib/control.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { withMic } from "../../mod/lib/placement.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { keyPicks, keyStatus } from "../../mod/lib/keys.js";

test("the coaching names the key as bound and the mic, or the key alone", () => {
  assert.equal(coach(null, "Ctrl+Space"), "Press Ctrl+Space or click the mic, then read aloud:");
  assert.equal(coach(null, "F8", { mic: false }), "Press F8, then read aloud:");
  assert.equal(coach("starting", "Ctrl+Space"), "Starting… wait for the bars before you speak.");
  assert.equal(coach("recording", "Ctrl+Space"), "Speak now: the bars on the mic follow your voice. Press Ctrl+Space or click ■ when you're done.");
  assert.equal(coach("recording", "F8", { mic: false }), "Speak now: the bars follow your voice. Press F8 again when you're done.");
  assert.equal(coach("transcribing", "Ctrl+Space"), "Transcribing…");
});

test("what setup heard, and the line it ends on", () => {
  assert.equal(heardLine("Open the file."), "I heard: “Open the file.”");
  assert.equal(doneLine("Ctrl+Space"), "You're set. Press Ctrl+Space in a terminal to dictate.");
});

test("the key and the mic practise only while setup waits for them in its window", () => {
  const p = (over: Record<string, unknown> = {}) => ({ phase: "idle", flat: false, offer: null, ...over });
  assert.equal(practiceArmed(p(), { window: true }), true);
  assert.equal(practiceArmed(p({ phase: "running" }), { window: true }), true);
  // In the setup dialog (before "Try it") nothing starts: the terminal under it is not the place.
  assert.equal(practiceArmed(p(), { window: false }), false);
  // While the microphones are listed the key waits for a pick; after the transcript, for Done.
  assert.equal(practiceArmed(p({ flat: true }), { window: true }), false);
  assert.equal(practiceArmed(p({ phase: "heard" }), { window: true }), false);
  assert.equal(practiceArmed(p({ phase: "heard", offer: { id: "small" } }), { window: true }), false);
  assert.equal(practiceArmed(p({ phase: "done" }), { window: true }), false);
});

/**
 * Setup's window and the mic, in window px, as herdr's Herdr layout draws them (journey J1.2): the tab node ends 8 px
 * from the window's right and bottom, and the mic floats 12 px in from its corner, 42 × 44 px with its frame. Every
 * one of these grows with herdr's zoom, as does the overlay's size; the window's size and `at` are window px (seen in
 * journey J1.2 at zoom 1.2).
 */
function placed(window: { width: number; height: number }, zoom: number) {
  const at = coachAt(window, { mic: true, zoom });
  const coach = { x: at.x, y: at.y, right: at.x + at.width * zoom, bottom: at.y + at.height * zoom, width: at.width, height: at.height };
  const mic = { x: window.width - (20 + 42) * zoom, y: window.height - (20 + 44) * zoom, right: window.width - 20 * zoom, bottom: window.height - 20 * zoom };
  return { coach, mic, seen: `${window.width}×${window.height} at zoom ${zoom}: ${JSON.stringify(coach)}, mic ${JSON.stringify(mic)}` };
}

test("setup's window sits at the bottom right, just above the mic, at full size when there is room", () => {
  for (const zoom of [0.8, 1, 1.2, 1.5, 2]) {
    const { coach, mic, seen } = placed({ width: 1280, height: 820 }, zoom);
    assert.deepEqual([coach.width, coach.height], [COACH.width, COACH.height], `full size: ${seen}`);
    assert.ok(coach.bottom <= mic.y - 4 * zoom, `above the mic, with a gap: ${seen}`);
    assert.ok(coach.bottom >= mic.y - 40 * zoom, `close to the mic: ${seen}`);
    assert.ok(coach.right >= mic.right - 40 * zoom, `right edge near the mic's: ${seen}`);
  }
  const window = { width: 1280, height: 820 };
  // No zoom given: 1.
  assert.deepEqual(coachAt(window, { mic: true }), coachAt(window, { mic: true, zoom: 1 }));
  assert.equal(coachAt(window, { mic: false }), null);
  assert.equal(coachAt(null, { mic: true }), null);
});

test("setup's window never covers the mic nor leaves herdr's window, however small the window or large the zoom", () => {
  for (const window of [{ width: 1280, height: 820 }, { width: 800, height: 500 }, { width: 600, height: 400 }, { width: 420, height: 300 }, { width: 200, height: 100 }]) {
    for (const zoom of [0.8, 1, 1.2, 1.5, 2]) {
      const { coach, mic, seen } = placed(window, zoom);
      assert.ok(coach.x >= 0 && coach.y >= 0 && coach.right <= window.width && coach.bottom <= window.height, `inside the window: ${seen}`);
      const apart = coach.right <= mic.x || coach.bottom <= mic.y || coach.x >= mic.right || coach.y >= mic.bottom;
      assert.ok(apart, `not over the mic: ${seen}`);
    }
  }
  // 800 × 500 at 1.5 has no room above the mic for the whole window, but room beside it: full size, left of the mic.
  const { coach, mic, seen } = placed({ width: 800, height: 500 }, 1.5);
  assert.deepEqual([coach.width, coach.height], [COACH.width, COACH.height], `full size: ${seen}`);
  assert.ok(coach.right <= mic.x - 4 * 1.5 && coach.right >= mic.x - 40 * 1.5, `just left of the mic: ${seen}`);
});

test("a practice dictation is finished by the key from any pane, and its end says it was the practice", () => {
  const c = new Control();
  c.attempt(null);
  c.started("d-1", null, { practice: true });
  assert.equal(c.mine.practice, true);
  assert.equal(c.elsewhere("t2", "key"), false);
  const form = c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "returned" } });
  assert.deepEqual([form.kind, form.practice], ["inserted", true]);

  const d = new Control();
  d.attempt("t1");
  d.started("d-2", "t1");
  assert.equal(d.elsewhere("t2", "key"), true);
  assert.equal(d.elsewhere("t1", "key"), false);
  assert.equal(d.elsewhere("t2", "click"), false);
  assert.equal(d.elsewhere(null, "key"), false);
  assert.equal(d.applyState({ sessions: [], last_outcome: { id: "d-2", code: "inserted" } }).practice, undefined);
});

test("while setup waits for the practice, the idle mic is not dimmed", () => {
  const c = new Control();
  assert.equal(c.view({ terminal: false }).dim, true);
  assert.equal(c.view({ terminal: false, practice: true }).dim, false);
});

test("in a journey sandbox the mic setup places records what it shows, as the journeys' own mic does", () => {
  const layout = { id: "main", type: "block", content: { tab: "active" } };
  const props = (l: { floating: { content: { props: Record<string, unknown> } }[] }) => l.floating[0].content.props;
  assert.deepEqual(props(withMic(layout)), {});
  assert.deepEqual(props(withMic(layout, { journey: true })), { journey: true });
  assert.deepEqual(props(withMic(layout, { hidden: true, journey: true })), { hidden: true, journey: true });
});

test("setup's key step lists every free key to pick from, Ctrl+Space suggested and picked first", () => {
  const free = keyPicks(keyStatus([]), null);
  assert.deepEqual(free.rows.map((r: { label: string }) => r.label), ["Ctrl+Space · suggested", "Ctrl+Alt+Space", "Alt+Shift+Space", "F8"]);
  assert.equal(free.pick, "ctrl-space");
  assert.deepEqual(free.rows.filter((r: { on: boolean }) => r.on).map((r: { id: string }) => r.id), ["ctrl-space"]);
  // The person moved to F8.
  assert.equal(keyPicks(keyStatus([]), "f8").pick, "f8");
  // Ctrl+Space taken: it is not offered; the first free key is picked, and a pick that is no longer free is dropped.
  const taken = keyPicks(keyStatus([{ section: "terminal", keys: "ctrl-space", action: "send:x" }]), "ctrl-space");
  assert.deepEqual(taken.rows.map((r: { id: string }) => r.id), ["ctrl-alt-space", "alt-shift-space", "f8"]);
  assert.equal(taken.pick, "ctrl-alt-space");
  assert.deepEqual(keyPicks({ bound: "f8" }, null), { rows: [], pick: null });
});

// Review of #45, findings 1, 2 and 5: one owner of the hold while any setup view is open.
test("the hold: a setup view takes it at once, renews it, and never fights another view for it", () => {
  const t = 1_000_000;
  const dialog = { by: "d", window: false, armed: false };
  const win = { by: "w", window: true, armed: true };
  // Nobody holds it: the view takes it.
  const taken = nextHold(null, dialog, t);
  assert.deepEqual(taken, { until: t + PRACTICE_MS, armed: false, by: "d", window: false });
  // Held as wanted and fresh: no write (every write redraws every mod).
  assert.equal(nextHold(taken, dialog, t + 1000), undefined);
  // Close to running out: renewed.
  assert.equal(nextHold(taken, dialog, t + PRACTICE_MS - 1000)?.until, t + 2 * PRACTICE_MS - 1000);
  // The window takes over from a dialog; a dialog never takes it back from a window (no redraw ping-pong).
  const byWindow = nextHold(taken, win, t + 10);
  assert.deepEqual([byWindow.by, byWindow.armed], ["w", true]);
  assert.equal(nextHold(byWindow, dialog, t + 20), undefined);
  // A second window or a second dialog leaves the owner alone, too.
  assert.equal(nextHold(byWindow, { by: "w2", window: true, armed: true }, t + 20), undefined);
  assert.equal(nextHold(taken, { by: "d2", window: false, armed: false }, t + 20), undefined);
  // The owner changes its mind (the microphones are listed): written.
  assert.equal(nextHold(byWindow, { ...win, armed: false }, t + 30).armed, false);
  // A hold that ran out is anyone's.
  assert.equal(nextHold(byWindow, dialog, t + 10 + PRACTICE_MS + 1).by, "d");
  // Only the owner releases it: a dialog closing for "Try it" leaves the window's hold.
  assert.equal(releaseHold(byWindow, "d"), undefined);
  assert.equal(releaseHold(byWindow, "w"), null);
});

// Review of #45, finding 6: the session id may come before or after the session's events.
test("setup picks up the mic's practice session from its state, a level, or its outcome", () => {
  const p = (over: Record<string, unknown> = {}) => ({ id: null, lastId: null, flat: false, phase: "idle", ...over });
  assert.equal(pickUp(p(), "d-1", { sessions: [{ id: "d-1" }] }), "live");
  assert.equal(pickUp(p(), "d-1", { level: "d-1" }), "live");
  // The id arrived after the dictation ended: its outcome still counts.
  assert.equal(pickUp(p(), "d-1", { last: { id: "d-1", code: "returned" } }), "ended");
  assert.equal(pickUp(p(), "d-1", {}), null);
  assert.equal(pickUp(p(), null, { sessions: [{ id: "d-1" }] }), null);
  // Already followed, already over, or setup no longer waits for it.
  assert.equal(pickUp(p({ id: "d-1" }), "d-1", { sessions: [{ id: "d-1" }] }), null);
  assert.equal(pickUp(p({ lastId: "d-1" }), "d-1", { last: { id: "d-1" } }), null);
  assert.equal(pickUp(p({ flat: true }), "d-1", { sessions: [{ id: "d-1" }] }), null);
  assert.equal(pickUp(p({ phase: "skipped" }), "d-1", { sessions: [{ id: "d-1" }] }), null);
});

// Review of #45, finding 4: setup stopping the practice is not the person discarding it.
test("a practice cancelled by setup leaves the mic quiet; one the person cancelled on the mic shows Discarded", () => {
  const ended = (c: InstanceType<typeof Control>, id: string) => c.applyState({ sessions: [], last_outcome: { id, code: "cancelled" } });
  const bySetup = new Control();
  bySetup.attempt(null);
  bySetup.started("d-1", null, { practice: true });
  assert.equal(ended(bySetup, "d-1"), null);
  assert.equal(bySetup.view({ terminal: true }).kind, "mic");

  const byMic = new Control();
  byMic.attempt(null);
  byMic.started("d-2", null, { practice: true });
  byMic.cancelRequested("d-2");
  assert.equal(ended(byMic, "d-2").kind, "discarded");

  // A dictation into a terminal cancelled elsewhere shows Discarded once the connection stays open (Earful stopping
  // closes it, and then the dictation was lost: control.test.ts).
  const normal = new Control();
  normal.attempt("t1");
  normal.started("d-3", "t1");
  assert.equal(ended(normal, "d-3"), null);
  assert.equal(normal.confirmCancel("d-3").kind, "discarded");
});

test("only the window ends the shared practice session; another setup view ends only its own (review of #45, A)", () => {
  assert.deepEqual(sessionToEnd({ window: true, own: null, shared: { id: "d-1" } }), { id: "d-1", clear: true });
  assert.deepEqual(sessionToEnd({ window: false, own: null, shared: { id: "d-1" } }), { id: null, clear: false });
  assert.deepEqual(sessionToEnd({ window: false, own: "d-2", shared: { id: "d-2" } }), { id: "d-2", clear: true });
  assert.deepEqual(sessionToEnd({ window: true, own: null, shared: null }), { id: null, clear: false });
});

test("the window names the step setup needs, in the words of its row (review of #45, B)", () => {
  assert.equal(backLine("Start the dictation service"), "Setup needs a step before you can try it: start the dictation service.");
  assert.equal(backLine("Add the mic"), "Setup needs a step before you can try it: add the mic.");
});
