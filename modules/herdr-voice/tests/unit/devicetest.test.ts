// The popup's microphone picker and its device test (mod/lib/devicetest.js).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { DevicePicker, PickerConnection, pickerKeyAction, takeDevices } from "../../mod/lib/devicetest.js";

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
  await p.present(call, false);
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
  await p.present(call, false);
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
  await p.present(call, false);
  assert.equal(await p.pick(call, "USB Headset"), "USB Headset");
  assert.equal(p.open, false);
  assert.deepEqual(methods(), ["devices.monitor", "devices.unmonitor"]);
});

test("after the 60 s end the bars stand still and Listen again starts a new test", async () => {
  const { call, methods } = fakeCall();
  const p = new DevicePicker();
  await p.present(call, false);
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
  await p.present(call, true);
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
  await p.present(call, false);
  // Earful ends the test when a dictation starts; its last event says so.
  p.accept(levels("t-1", 0, true));
  assert.equal(p.listenAgain(true), false, "not while the dictation runs");
  assert.equal(p.listenAgain(false), true);

  const refused = fakeCall({ refuse: true });
  const q = new DevicePicker();
  await q.present(refused.call, false);
  assert.equal(q.listenAgain(false), true);
  await q.hide(refused.call);
  assert.deepEqual(refused.methods(), ["devices.monitor"], "a refused test holds nothing to stop");
});

test("only this test's events count, matched by its test_id", async () => {
  const { call } = fakeCall();
  const p = new DevicePicker();
  // Before `devices.monitor` has answered, no test is ours.
  assert.equal(p.accept(levels("t-1", 0.6)), false);
  await p.present(call, false);
  // Another client's test, or one this one replaced: its late `ended` must not stop ours.
  assert.equal(p.accept(levels("t-9", 0, true)), false);
  assert.equal(p.listenAgain(false), false);
  assert.equal(p.accept(null), false);
  assert.equal(p.accept(levels("t-1", 0.6)), true);
});

test("closed while the test was starting: it is stopped once it has started", async () => {
  const f = fakeCall({ hold: true });
  const p = new DevicePicker();
  const showing = p.present(f.call, false);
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
  await p.present(call, false);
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

test("the highlight starts on the current device", async () => {
  const { call } = fakeCall();
  const p = new DevicePicker();
  await p.present(call, false, 2);
  assert.equal(p.highlight, 2);
  p.move(3, true);
  assert.equal(p.highlight, 0);
});

test("keys in the list: arrows, Enter, L or Shift+L, and Esc closes only the list", () => {
  assert.deepEqual(["down", "up", "enter", "l", "L", "escape", "x", undefined].map(pickerKeyAction), ["down", "up", "pick", "listen", "listen", "close", null, null]);
});

/** A fake RpcClient: `call` as fakeCall, whether it was closed, and `drop()`, Earful closing the connection. */
function fakeClient(options = {}) {
  const f = fakeCall(options);
  const handlers: (() => void)[] = [];
  const client = {
    ...f,
    closed: false,
    onClose(h: () => void) {
      handlers.push(h);
    },
    finish() {
      if (client.closed) return;
      client.closed = true;
      for (const h of handlers.splice(0)) h();
    },
    close() {
      client.finish();
    },
    drop() {
      client.finish();
    },
  };
  return client;
}

test("a dropped connection is noticed: no client is kept and the popup hears of it (#47)", async () => {
  const drops: string[] = [];
  const link = new PickerConnection({ onDrop: () => drops.push("dropped") });
  const client = fakeClient();
  await link.connect(async () => client);
  client.drop();
  assert.equal(link.client, null);
  assert.deepEqual(drops, ["dropped"]);
  await assert.rejects(link.call("result.last", {}), /not connected/i, "a call without a connection fails plainly");
  const again = fakeClient();
  await link.connect(async () => again);
  assert.equal(link.client, again, "connecting again works");
  assert.equal(link.picker.open, false);
});

test("the microphone list stays open across a dropped connection and its test starts again on the new one (#47)", async () => {
  const link = new PickerConnection();
  const client = fakeClient();
  await link.connect(async () => client);
  await link.showPicker(false, 1);
  link.picker.accept(levels("t-1", 0.6));
  // herdr-app closes a connection whose reader fell 8 messages behind (live levels on a loaded machine).
  client.drop();
  assert.equal(link.picker.open, true, "the list does not close in your face");
  assert.equal(link.picker.highlight, 1);
  assert.equal(link.picker.listenAgain(false), false, "no Listen again while it reconnects");
  assert.equal(link.picker.accept(levels("t-1", 0.6)), false, "the old test's levels no longer count");
  const again = fakeClient();
  await link.connect(async () => again);
  await link.resume(false);
  assert.deepEqual(again.methods(), ["devices.monitor"], "the test starts again on the new connection");
  assert.equal(link.picker.accept(levels("t-1", 0.5)), true, "the new test's levels show");
  assert.deepEqual(client.methods(), ["devices.monitor"], "nothing is sent on the closed connection");
});

test("a list left open by a drop closes when no new connection comes", async () => {
  const link = new PickerConnection();
  const client = fakeClient();
  await link.connect(async () => client);
  await link.showPicker(false, -1);
  client.drop();
  await link.resume(false);
  assert.equal(link.picker.open, false);
});

test("a list closed before the drop is not opened again", async () => {
  const link = new PickerConnection();
  const client = fakeClient();
  await link.connect(async () => client);
  client.drop();
  const again = fakeClient();
  await link.connect(async () => again);
  await link.resume(false);
  assert.equal(link.picker.open, false);
  assert.deepEqual(again.methods(), []);
});

test("closing or replacing the connection on purpose is not a drop", async () => {
  const drops: string[] = [];
  const link = new PickerConnection({ onDrop: () => drops.push("dropped") });
  await link.connect(async () => fakeClient());
  await link.connect(async () => fakeClient());
  link.close();
  assert.deepEqual(drops, []);
});

test("connecting again closes the old connection, stopping its test there first", async () => {
  const link = new PickerConnection();
  const first = fakeClient();
  await link.connect(async () => first);
  await link.showPicker(false, -1);
  const second = fakeClient();
  await link.connect(async () => second);
  assert.deepEqual(first.methods(), ["devices.monitor", "devices.unmonitor"], "the test is stopped on the connection that owns it");
  assert.equal(first.closed, true);
  assert.equal(link.client, second);
  assert.equal(link.picker.open, false);
  assert.deepEqual(second.methods(), []);
});

test("leaving for setup with the list open stops the test and keeps the connection", async () => {
  const link = new PickerConnection();
  const client = fakeClient();
  await link.connect(async () => client);
  await link.showPicker(false, -1);
  await link.hidePicker();
  assert.deepEqual(client.methods(), ["devices.monitor", "devices.unmonitor"]);
  assert.equal(link.picker.open, false);
  assert.equal(client.closed, false);
});

test("a popup closed while it connects never starts a test, and its connection closes", async () => {
  const link = new PickerConnection();
  const client = fakeClient();
  let connected: () => void = () => {};
  const opening = link.connect(() => new Promise((r) => (connected = () => r(client))));
  link.close();
  connected();
  assert.equal(await opening, null);
  assert.equal(client.closed, true);
  await link.showPicker(false, -1);
  assert.deepEqual(client.methods(), [], "no devices.monitor");
  assert.equal(link.picker.open, false);
});

test("closing the popup stops the test and closes the connection", async () => {
  const link = new PickerConnection();
  const client = fakeClient();
  await link.connect(async () => client);
  await link.showPicker(false, -1);
  link.close();
  assert.deepEqual(client.methods(), ["devices.monitor", "devices.unmonitor"]);
  assert.equal(client.closed, true);
});
