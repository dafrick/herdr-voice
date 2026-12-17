// The popup's microphone picker and its device test (mod/lib/devicetest.js).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { DevicePicker, takeDevices } from "../../mod/lib/devicetest.js";

type Call = [string, unknown];

/** A fake `client.call` that records its calls; `devices.monitor` answers with test ids t-1, t-2, … */
function fakeCall({ refuse = false, hold = false } = {}) {
  const calls: Call[] = [];
  let n = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const call = async (method: string, params: unknown) => {
    calls.push([method, params]);
    if (method === "devices.monitor") {
      if (hold) await held;
      if (refuse) throw Object.assign(new Error("a dictation is active"), { code: "busy" });
      return { test_id: `t-${++n}` };
    }
    return {};
  };
  return { call, calls, release, methods: () => calls.map(([m]) => m) };
}

const levels = (test_id: string, level: number, ended = false) => ({
  test_id,
  devices: [
    { name: "Built-in Microphone", levels: Array(8).fill(0) },
    { name: "USB Headset", levels: Array(8).fill(level) },
  ],
  ended,
});
const devices = [
  { name: "Built-in Microphone", default: true },
  { name: "USB Headset", default: false },
];

test("the test starts when the picker opens and its levels show", async () => {
  const { call, calls } = fakeCall();
  const p = new DevicePicker();
  await p.show(call, false);
  assert.deepEqual(calls, [["devices.monitor", {}]]);
  assert.equal(p.open, true);
  assert.equal(p.accept(levels("t-1", 0.6)), true);
  const rows = p.rows(devices);
  assert.deepEqual(
    rows.map((r: { id: string; heard: boolean }) => [r.id, r.heard]),
    [
      ["system", false],
      ["Built-in Microphone", false],
      ["USB Headset", true],
    ],
  );
  assert.equal(p.listenAgain(false), false, "no Listen again while the test runs");
});

test("closing the picker stops the test; its late levels are ignored", async () => {
  const { call, methods } = fakeCall();
  const p = new DevicePicker();
  await p.show(call, false);
  await p.hide(call);
  assert.deepEqual(methods(), ["devices.monitor", "devices.unmonitor"]);
  assert.equal(p.open, false);
  assert.equal(p.accept(levels("t-1", 0.6)), false);
  // Closed again: nothing more to stop.
  await p.hide(call);
  assert.deepEqual(methods(), ["devices.monitor", "devices.unmonitor"]);
});

test("picking a device closes the picker and stops the test", async () => {
  const { call, methods } = fakeCall();
  const p = new DevicePicker();
  await p.show(call, false);
  assert.equal(await p.pick(call, "USB Headset"), "USB Headset");
  assert.equal(p.open, false);
  assert.deepEqual(methods(), ["devices.monitor", "devices.unmonitor"]);
});

test("after the 60 s end the bars stand still and Listen again starts a new test", async () => {
  const { call, methods } = fakeCall();
  const p = new DevicePicker();
  await p.show(call, false);
  p.accept(levels("t-1", 0.6));
  assert.equal(p.accept(levels("t-1", 0, true)), true);
  assert.equal(p.listenAgain(false), true);
  for (const r of p.rows(devices)) assert.equal(r.heard, false);
  // An ended test holds no devices: closing needs no unmonitor.
  await p.listen(call, false);
  assert.deepEqual(methods(), ["devices.monitor", "devices.monitor"]);
  assert.equal(p.listenAgain(false), false);
  assert.equal(p.accept(levels("t-1", 0.6)), false, "the first test's events no longer count");
  assert.equal(p.accept(levels("t-2", 0.6)), true);
});

test("nothing starts during a dictation; Listen again waits for its end", async () => {
  const { call, calls } = fakeCall();
  const p = new DevicePicker();
  await p.show(call, true);
  assert.deepEqual(calls, [], "no test while a dictation is active");
  assert.equal(p.open, true);
  assert.equal(p.listenAgain(true), false);
  await p.listen(call, true);
  assert.deepEqual(calls, []);
  // Without a test the rows have no bars.
  for (const r of p.rows(devices)) assert.equal(r.levels, null);
  // Once the dictation has ended the test can run.
  assert.equal(p.listenAgain(false), true);
  await p.listen(call, false);
  assert.deepEqual(calls, [["devices.monitor", {}]]);
  await p.hide(call);
});

test("a dictation that starts during the test ends it; a refused start counts as ended", async () => {
  const { call } = fakeCall();
  const p = new DevicePicker();
  await p.show(call, false);
  // Earful ends the test when a dictation starts; its last event says so.
  p.accept(levels("t-1", 0, true));
  assert.equal(p.listenAgain(true), false, "not while the dictation runs");
  assert.equal(p.listenAgain(false), true);

  const refused = fakeCall({ refuse: true });
  const q = new DevicePicker();
  await q.show(refused.call, false);
  assert.equal(q.listenAgain(false), true);
  await q.hide(refused.call);
  assert.deepEqual(refused.methods(), ["devices.monitor"], "a refused test holds nothing to stop");
});

test("only this test's events count, matched by its test_id", async () => {
  const { call } = fakeCall();
  const p = new DevicePicker();
  // Before `devices.monitor` has answered, no test is ours.
  assert.equal(p.accept(levels("t-1", 0.6)), false);
  await p.show(call, false);
  // Another client's test, or one this one replaced: its late `ended` must not stop ours.
  assert.equal(p.accept(levels("t-9", 0, true)), false);
  assert.equal(p.listenAgain(false), false);
  assert.equal(p.accept(null), false);
  assert.equal(p.accept(levels("t-1", 0.6)), true);
});

test("closed while the test was starting: it is stopped once it has started", async () => {
  const f = fakeCall({ hold: true });
  const p = new DevicePicker();
  const showing = p.show(f.call, false);
  await p.hide(f.call);
  f.release();
  await showing;
  assert.equal(p.open, false);
  assert.equal(f.methods().at(-1), "devices.unmonitor");
  assert.equal(p.accept(levels("t-1", 0.6)), false);
});

test("the arrow keys move through the list, wrapping; it starts on nothing", async () => {
  const { call } = fakeCall();
  const p = new DevicePicker();
  await p.show(call, false);
  assert.equal(p.highlight, -1);
  p.move(3, true);
  assert.equal(p.highlight, 0);
  p.move(3, false);
  assert.equal(p.highlight, 2);
  p.move(3, true);
  assert.equal(p.highlight, 0);
  await p.hide(call);
  assert.equal(p.highlight, -1);
  p.move(3, false);
  assert.equal(p.highlight, 2);
});

test("takeDevices keeps the levels of the test it names and notes its end", () => {
  const t = { testId: "t-2", test: null, testEnded: false };
  assert.equal(takeDevices(t, levels("t-1", 0.6, true)), false);
  assert.deepEqual(t, { testId: "t-2", test: null, testEnded: false });
  const live = levels("t-2", 0.6);
  assert.equal(takeDevices(t, live), true);
  assert.equal(t.test, live);
  assert.equal(takeDevices(t, levels("t-2", 0, true)), true);
  assert.equal(t.testEnded, true);
  assert.equal(takeDevices({ testId: null, test: null, testEnded: false }, levels("t-1", 0.6)), false);
});
