// The mic's connection to Earful during a dictation (main.js) and setup's (setup.js), when herdr-app drops it
// (#47 and its review): the mod runs in Node against herdr-stubs.ts and a stand-in Earful (fake-earful.ts).
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { FakeEarful } from "./fake-earful.ts";
import { asyncCx, live, newRun } from "./herdr-stubs.ts";
// @ts-expect-error -- the mod is plain JavaScript without types
const { default: HerdrVoice } = await import("../../mod/main.js");

/** Waits until `ready()` holds, letting the mod's tasks and the stand-in Earful run meanwhile. */
async function until(ready: () => boolean, what: string) {
  for (let i = 0; i < 5_000; i++) {
    if (ready()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`never happened: ${what}`);
}

const pass = async (n = 50) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

/** Views the tests opened: each closes after its test, before the next test's Earful takes over `live`. */
const opened: { close: () => unknown }[] = [];
// The drops these tests cause are logged (rpc.js); the log stays quiet here.
beforeEach(() => {
  mock.restoreAll();
  mock.method(console, "error", () => {});
});
afterEach(async () => {
  for (const v of opened.splice(0)) await v.close();
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
});

/** A stand-in Earful whose `dictation.start` records into pane t1, and whose state lists the session. */
function recordingEarful() {
  const fake = new FakeEarful();
  let sessions: Record<string, unknown>[] = [];
  fake.answers["dictation.status"] = () => ({ sessions });
  fake.answers["dictation.start"] = (p) => {
    const target = p.target as { terminal?: string } | undefined;
    sessions = [{ id: "d-1", owner: "herdr-voice", state: "recording", target_label: target?.terminal ?? "herdr-voice" }];
    fake.event("event.state", { sessions });
    return { id: "d-1", state: "recording" };
  };
  const end = () => {
    sessions = [];
    return {};
  };
  fake.answers["dictation.finish"] = end;
  fake.answers["dictation.cancel"] = end;
  return fake;
}

/** The mic, its Earful found. */
async function mic(fake: FakeEarful) {
  live.checking = () => false;
  live.exec = fake.exec;
  live.connect = fake.connect;
  live.props = () => ({});
  live.focused = () => ({ terminal: "t1" });
  const view = new HerdrVoice();
  view.init({}, asyncCx(newRun()));
  opened.push(view);
  const m = view.part;
  await until(() => Boolean(m.earful), "Earful found");
  return m;
}

/** The mic with a dictation of its own recording in t1. */
async function recording(fake: FakeEarful) {
  const m = await mic(fake);
  await m.toggle(asyncCx(newRun()), "key");
  await until(() => m.control.mine?.id === "d-1" && m.control.session()?.state === "recording", "recording");
  return m;
}

/** What the mic shows now, as words. */
const shown = (m: { control: { form: { text?: string } | null } }) => m.control.form?.text ?? null;

test("the key pressed while the mic connects again after a drop still finishes the dictation (#47 review, finding 1)", async () => {
  const fake = recordingEarful();
  const m = await recording(fake);
  let release = () => {};
  fake.statusGate = new Promise<void>((r) => (release = r));
  fake.open!.drop();
  await until(() => fake.commands.some((c) => c.endsWith("status --json")), "the mic asks whether Earful runs");
  const pressed = m.toggle(asyncCx(newRun()), "key");
  await pass();
  release();
  await pressed;
  await until(() => fake.calls("dictation.finish").length === 1, "finish sent");
  assert.equal(fake.calls("dictation.finish")[0].connection, 2);
  assert.deepEqual(fake.calls("dictation.finish")[0].params, { id: "d-1" });
});

test("× pressed while the mic connects again after a drop still cancels the dictation (#47 review, finding 1)", async () => {
  const fake = recordingEarful();
  const m = await recording(fake);
  let release = () => {};
  fake.statusGate = new Promise<void>((r) => (release = r));
  fake.open!.drop();
  await until(() => fake.commands.some((c) => c.endsWith("status --json")), "the mic asks whether Earful runs");
  const pressed = m.cancel(asyncCx(newRun()));
  await pass();
  release();
  await pressed;
  await until(() => fake.calls("dictation.cancel").length === 1, "cancel sent");
  assert.equal(fake.calls("dictation.cancel")[0].connection, 2);
});

test("finish that can't go over a connection goes through `earful finish`, so the mic never stays open (#47 review, finding 1)", async () => {
  const fake = recordingEarful();
  const m = await recording(fake);
  let release = () => {};
  fake.statusGate = new Promise<void>((r) => (release = r));
  fake.status = "timeout";
  fake.starts = false;
  fake.open!.drop();
  await until(() => fake.commands.some((c) => c.endsWith("status --json")), "the mic asks whether Earful runs");
  const pressed = m.toggle(asyncCx(newRun()), "key");
  await pass();
  release();
  fake.statusGate = null;
  await pressed;
  assert.ok(fake.commands.some((c) => c.endsWith("finish d-1 --json")), fake.commands.join("\n"));
  // It could not be told whether Earful stopped: the mic does not say it did.
  await until(() => shown(m) !== null, "the mic says what happened");
  assert.equal(shown(m), "Dictation lost · Couldn't reach Earful");
});

test("a key press while the mic connects again shows at once that it is reconnecting (#69 review, note 2)", async () => {
  const fake = recordingEarful();
  const m = await recording(fake);
  let release = () => {};
  fake.statusGate = new Promise<void>((r) => (release = r));
  fake.open!.drop();
  await until(() => fake.commands.some((c) => c.endsWith("status --json")), "the mic asks whether Earful runs");
  const run = newRun();
  const pressed = m.toggle(asyncCx(run), "key");
  await pass();
  assert.equal(m.control.view({}).text, "Reconnecting to Earful…");
  release();
  fake.statusGate = null;
  await pressed;
  await until(() => fake.calls("dictation.finish").length === 1, "finish sent");
  assert.notEqual(m.control.view({}).text, "Reconnecting to Earful…");
});

test("a start whose reply was lost, when the mic can't connect again, shows one message and cancels it through the CLI (#69 review, note 1)", async () => {
  const fake = recordingEarful();
  const m = await mic(fake);
  const shownTexts: string[] = [];
  const show = m.control.show.bind(m.control);
  m.control.show = (form: { text?: string }) => {
    if (form.text) shownTexts.push(form.text);
    return show(form);
  };
  // The start reaches Earful, its reply is lost, and from then on no connection can be made.
  const start = fake.answers["dictation.start"];
  fake.answers["dictation.start"] = (p) => {
    fake.starts = false;
    return start(p);
  };
  fake.dropOn.add("dictation.start");
  await m.toggle(asyncCx(newRun()), "key");
  await until(() => shownTexts.length > 0, "the mic says what happened");
  await pass(200);
  assert.deepEqual(shownTexts, ["Dictation lost · Couldn't reach Earful"]);
  // Earful records on with nobody to stop it: the session its state lists for this pane is cancelled.
  assert.ok(fake.commands.some((c) => c.endsWith("cancel d-1 --json")), fake.commands.join("\n"));
});

test("a drop after dictation.start was sent adopts the session Earful started, and never says it couldn't start (#47 review, finding 2)", async () => {
  const fake = recordingEarful();
  const m = await mic(fake);
  fake.dropOn.add("dictation.start");
  await m.toggle(asyncCx(newRun()), "key");
  await until(() => m.control.mine?.id === "d-1", "the session is ours");
  assert.equal(fake.calls("dictation.start").length, 1, "started once");
  assert.equal(shown(m), null);
  await m.toggle(asyncCx(newRun()), "key");
  await until(() => fake.calls("dictation.finish").length === 1, "the key finishes it");
});

test("a status that doesn't answer in time during a dictation is not a stop: the mic connects again (#47 review, finding 3)", async () => {
  const fake = recordingEarful();
  const m = await recording(fake);
  fake.status = "timeout";
  fake.open!.drop();
  await until(() => fake.sockets.length === 2 && Boolean(m.client) && !m.client.closed, "connected again");
  await pass();
  assert.equal(m.control.mine?.id, "d-1");
  assert.equal(shown(m), null);
});

test("a drop from a service that stopped says the dictation is lost because Earful stopped (#47 review, finding 3)", async () => {
  const fake = recordingEarful();
  const m = await recording(fake);
  fake.status = "stopped";
  fake.open!.drop();
  await until(() => shown(m) !== null, "the mic says what happened");
  assert.equal(shown(m), "Dictation lost · Earful stopped");
  assert.equal(fake.sockets.length, 1);
});

test("connected again to a service that no longer lists the dictation, the mic says it was lost (#47 review)", async () => {
  // The old service was stopping as the mic connected again, and a new one started: it knows nothing of it.
  const fake = recordingEarful();
  const m = await recording(fake);
  fake.answers["dictation.status"] = () => ({ sessions: [] });
  fake.open!.drop();
  await until(() => shown(m) !== null, "the mic says what happened");
  assert.equal(shown(m), "Dictation lost · Earful stopped");
  assert.equal(m.control.active(), false);
});

// --- Setup ----------------------------------------------------------------------------------------------------------

/** Setup (the popup at its setup section), connected to `fake`. */
async function setup(fake: FakeEarful) {
  live.checking = () => false;
  live.exec = fake.exec;
  live.connect = fake.connect;
  live.props = () => ({ view: "popup", section: "setup" });
  const view = new HerdrVoice();
  view.init({}, asyncCx(newRun()));
  opened.push({ close: () => view.part.link.close() });
  const s = view.part.setupFlow;
  await until(() => Boolean(s.loaded && s.client && s.models), "setup connected");
  return s;
}

test("setup connects again after a drop, and its microphone test starts again (#47 review, finding 11)", async () => {
  const fake = new FakeEarful();
  fake.answers["devices.monitor"] = () => ({ test_id: `m-${fake.sockets.length}` });
  const s = await setup(fake);
  Object.assign(s.practice, { flat: true, phase: "idle" });
  await s.testDevices(asyncCx(newRun()));
  assert.equal(s.practice.testId, "m-1");
  fake.open!.drop();
  await until(() => fake.sockets.length === 2 && fake.calls("devices.monitor").length === 2, "the test runs on the new connection");
  assert.equal(fake.calls("devices.monitor")[1].connection, 2);
  await until(() => s.practice.testId === "m-2", "its levels are this test's");
});

test("setup's model download asked for while it connects again is sent on the new connection (#47 review, finding 9)", async () => {
  const fake = new FakeEarful();
  const s = await setup(fake);
  s.client.close();
  await s.installModel(asyncCx(newRun()), "small");
  assert.equal(fake.calls("models.install").length, 1);
  assert.equal(s.progress?.id, "small");
  assert.equal(s.failed, null);
});

test("setup's download whose reply was lost is asked for again on the new connection, so its failure shows (#69 review, note 3)", async () => {
  const fake = new FakeEarful();
  const s = await setup(fake);
  fake.dropOn.add("models.install");
  await s.installModel(asyncCx(newRun()), "small");
  assert.equal(s.progress?.id, "small");
  await until(() => fake.sockets.length === 2 && fake.calls("models.install").length === 2, "asked for again on the new connection");
  assert.equal(fake.calls("models.install")[1].connection, 2);
  fake.event("event.models", { id: "small", state: "failed", detail: "checksum mismatch", received_bytes: 0, total_bytes: 1 });
  await until(() => s.progress === null, "the download is no longer shown");
  assert.ok(s.failed, "setup says the download failed");
});

test("on “Herdr”, a drop while recording ends in one notification at a time, and the key still finishes the dictation (#76 review, 4)", async () => {
  const fake = recordingEarful();
  // The toast mic: the mod's window on herdr's "Herdr", which posts herdr notifications instead of drawing.
  const toasts = new Map<string, string>();
  let next = 0;
  const saved = { notify: live.notify, closeOverlay: live.closeOverlay, shared: live.shared };
  live.notify = (n: { title: string }) => {
    const id = `o${++next}`;
    toasts.set(id, n.title);
    return id;
  };
  live.closeOverlay = (id: string) => void toasts.delete(id);
  live.shared = (key: string) => (key === "layout" ? "main" : null);
  try {
    live.checking = () => false;
    live.exec = fake.exec;
    live.connect = fake.connect;
    live.props = () => ({ view: "catcher" });
    live.focused = () => ({ terminal: "t1" });
    const view = new HerdrVoice();
    view.init({}, asyncCx(newRun()));
    opened.push(view);
    const m = view.part;
    await until(() => Boolean(m.earful), "Earful found");
    const render = () => view.render(asyncCx(newRun()));
    await m.toggle(asyncCx(newRun()), "key");
    await until(() => m.control.session()?.state === "recording", "recording");
    render();
    assert.deepEqual([...toasts.values()], ["Recording"]);
    // herdr drops the connection; the key is pressed while the mic connects again.
    let release = () => {};
    fake.statusGate = new Promise<void>((r) => (release = r));
    fake.open!.drop();
    await until(() => fake.commands.some((c) => c.endsWith("status --json")), "the mic asks whether Earful runs");
    const pressed = m.toggle(asyncCx(newRun()), "key");
    await pass();
    render();
    assert.deepEqual([...toasts.values()], ["Reconnecting to Earful…"], "its own words, in place of Recording");
    release();
    fake.statusGate = null;
    await pressed;
    await until(() => fake.calls("dictation.finish").length === 1, "finish sent");
    fake.event("event.state", { sessions: [], last_outcome: { id: "d-1", code: "inserted" } });
    await until(() => m.control.mine === null, "the dictation is over");
    render();
    assert.deepEqual([...toasts.values()], ["Inserted"], "one notification, the result; the reconnect's is closed");
  } finally {
    Object.assign(live, saved);
  }
});

test("a cancel while dictation.start is unanswered cancels the session once its reply comes (#76 review, after #69)", async () => {
  const fake = recordingEarful();
  const m = await mic(fake);
  const start = fake.answers["dictation.start"];
  let reply = () => {};
  const replied = new Promise<void>((r) => (reply = r));
  fake.answers["dictation.start"] = async (p) => {
    await replied;
    return start(p);
  };
  const pressed = m.toggle(asyncCx(newRun()), "key");
  await until(() => fake.calls("dictation.start").length === 1, "start sent");
  await m.cancel(asyncCx(newRun()));
  assert.equal(m.control.view({ hovered: true }).text, "Cancelling");
  reply();
  await pressed;
  await until(() => fake.calls("dictation.cancel").length === 1, "the session is cancelled");
  assert.deepEqual(fake.calls("dictation.cancel")[0].params, { id: "d-1" });
  assert.equal(fake.calls("dictation.finish").length, 0);
});

test("a cancel while the start's reply was lost to a drop cancels the session the mic adopts (#76 review, after #69)", async () => {
  const fake = recordingEarful();
  const m = await mic(fake);
  let release = () => {};
  fake.statusGate = new Promise<void>((r) => (release = r));
  fake.dropOn.add("dictation.start");
  const pressed = m.toggle(asyncCx(newRun()), "key");
  await until(() => fake.commands.some((c) => c.endsWith("status --json")), "the mic asks whether Earful runs");
  await m.cancel(asyncCx(newRun()));
  release();
  fake.statusGate = null;
  await pressed;
  await until(() => fake.calls("dictation.cancel").length === 1, "the adopted session is cancelled");
  assert.deepEqual(fake.calls("dictation.cancel")[0].params, { id: "d-1" });
  assert.equal(m.control.cancelling, "d-1", "its end shows Discarded");
});
