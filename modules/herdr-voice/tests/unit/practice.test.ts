// The practice that ends setup, made with the real mic and key (mod/lib/practice.js, control.js; herdr-app-ui spec
// "Guided first dictation", "A clear end to setup").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { COACH, coach, coachAt, doneLine, heardLine, practiceArmed } from "../../mod/lib/practice.js";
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

test("setup's window sits at the bottom right, just above the mic; centred without one", () => {
  const at = coachAt({ width: 1280, height: 800 }, { mic: true });
  assert.ok(at.x + COACH.width <= 1280 && at.x + COACH.width >= 1280 - 40, `right edge near the window's: ${JSON.stringify(at)}`);
  // The mic is 12 px in from the bottom and about 42 px tall: the window ends above it.
  assert.ok(at.y + COACH.height <= 800 - 12 - 42, `above the mic: ${JSON.stringify(at)}`);
  assert.ok(at.y + COACH.height >= 800 - 160, `close to the mic: ${JSON.stringify(at)}`);
  assert.equal(coachAt({ width: 1280, height: 800 }, { mic: false }), null);
  assert.equal(coachAt(null, { mic: true }), null);
  // A window too small for it: never off screen.
  const small = coachAt({ width: 200, height: 100 }, { mic: true });
  assert.deepEqual([small.x >= 0, small.y >= 0], [true, true]);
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
