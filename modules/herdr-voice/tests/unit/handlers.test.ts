// The popup's handlers never use their `cx` once they have returned (review of #60). herdr's `cx` is valid only for
// the call that produced it: kept across an await it throws "cx is no longer valid", which rc.2's Save showed on real
// hardware. Here popup.js runs in Node against stand-ins for herdr, gpui-kit, gpui-base and websocket. Its render
// collects every click handler, and each one, every key the popup answers and the recording limit's Enter run with a
// `cx` that throws once the handler has returned. Work that awaits must take the `cx` of `cx.spawn`.
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { FakeEarful } from "./fake-earful.ts";
import { type Run, asyncCx, clicks, fire, handlerCx, live, newRun, settle, ui } from "./herdr-stubs.ts";
// @ts-expect-error -- the mod is plain JavaScript without types
const { Popup } = await import("../../mod/popup.js");
// @ts-expect-error -- the mod is plain JavaScript without types
const { CONNECTION_CLOSED, EarfulError } = await import("../../mod/lib/rpc.js");
// @ts-expect-error -- the mod is plain JavaScript without types
const { coachAt } = await import("../../mod/lib/practice.js");

/** A connected Earful that answers every call the popup makes; `calls` lists them. */
function earful(calls: string[]) {
  const config = { device: "system", model: "base", language: "auto", vocabulary: [], rules: [], limit_s: 300, idle_exit_s: 600, clients: { allowed_origins: [] } };
  return {
    closed: false,
    call: async (method: string, params: { patch?: Record<string, unknown> }) => {
      calls.push(method);
      if (method === "config.set") return { ...config, ...params.patch };
      if (method === "result.insert") return { delivery: { code: "inserted" } };
      return {};
    },
    close: () => {},
  };
}

/** A popup with its settings loaded, a last result, German picked and not saved, and a connected Earful. */
function popup(calls: string[]) {
  clicks.clear();
  ui.keyDown = null;
  const p = new Popup();
  const run = newRun();
  p.init({}, asyncCx(run));
  p.link.client = earful(calls);
  p.setConfig({ device: "system", model: "base", language: "auto", vocabulary: [], rules: [], limit_s: 300 });
  p.models = [{ id: "base", size_bytes: 300_000, installed: true }];
  p.result = { text: "Hello", raw: "Hello", outcome: { code: "inserted" } };
  p.handle = { is_focused: () => true, focus: () => {} };
  p.languageCode = "de";
  p.render(asyncCx(run));
  return p;
}

/** Renders `p` again (after its state changed), so `clicks` holds what it shows now. */
function rerender(p: { render: (cx: unknown) => unknown }) {
  clicks.clear();
  p.render(asyncCx(newRun()));
}

/** Runs `handler` with a handler's `cx`, ends that `cx`, and waits for what it started. */
async function handle(handler: (cx: unknown) => void): Promise<Run> {
  const run = newRun();
  const { cx, end } = handlerCx(run);
  handler(cx);
  end();
  await settle(run);
  return run;
}

/** Fails naming the handler when it used its `cx` after returning, or left a promise that failed. */
function assertClean(what: string, run: Run) {
  assert.deepEqual(run.stale, [], `${what} used its cx after it returned: ${run.stale.join(", ")}`);
  assert.deepEqual(run.rejected.map(String), [], `${what} left a failed promise`);
}

// --- The tests ----------------------------------------------------------------------------------------------------

test("every click in the popup leaves its cx alone once it has returned", async () => {
  popup([]);
  const ids = [...clicks.keys()];
  assert.ok(ids.includes("hv-save") && ids.includes("hv-copy") && ids.includes("hv-insert"), `render gave no Save, Copy or Insert again: ${ids.join(", ")}`);
  for (const id of ids) {
    const p = popup([]);
    const click = clicks.get(id)!;
    assertClean(id, await handle((cx) => click({}, cx)));
    assert.equal(p.message?.level === "error" ? p.message.text : null, null, `${id} showed an error`);
  }
});

test("the popup's keys leave their cx alone once they have returned", async () => {
  for (const key of ["enter", "c", "i", "g", "m", "k", "r", "a"]) {
    popup([]);
    const down = ui.keyDown!;
    assertClean(`the key ${key}`, await handle((cx) => down({ key }, cx)));
  }
});

test("Save from a click, Enter or the recording limit saves once and says Saved ✓", async () => {
  for (const how of ["click", "enter", "limit"] as const) {
    const calls: string[] = [];
    const p = popup(calls);
    const run = await handle((cx) => {
      if (how === "click") clicks.get("hv-save")!({}, cx);
      else if (how === "enter") ui.keyDown!({ key: "enter" }, cx);
      else p.limit.handlers.submit({}, cx);
    });
    assertClean(`Save by ${how}`, run);
    assert.equal(p.flashed, "save", `Save by ${how} did not say Saved ✓`);
    assert.deepEqual(calls.filter((c) => c === "config.set"), ["config.set"]);
  }
});

test("Saved ✓ goes again once its 1.5 s are up (#65)", async () => {
  // rc.2 kept "Saved ✓" for good. The timer flash() sets runs here with the cx a timer gets; the handler's own cx has
  // ended by then and throws when used, so a clear that reached for it would fail here.
  for (const how of ["click", "enter", "limit"] as const) {
    const p = popup([]);
    const run = await handle((cx) => {
      if (how === "click") clicks.get("hv-save")!({}, cx);
      else if (how === "enter") ui.keyDown!({ key: "enter" }, cx);
      else p.limit.handlers.submit({}, cx);
    });
    assert.equal(p.flashed, "save");
    assert.ok(run.timers.length > 0, `Save by ${how} set no timer to clear Saved ✓`);
    fire(run);
    await settle(run);
    assertClean(`Saved ✓ after Save by ${how}`, run);
    assert.equal(p.flashed, null, `Save by ${how}: Saved ✓ stayed`);
  }
});

test("Save pressed again while it is saving sends the settings once (review of #60)", async () => {
  const calls: string[] = [];
  const p = popup(calls);
  const run = await handle((cx) => {
    p.limit.handlers.submit({}, cx);
    p.limit.handlers.submit({}, cx);
    clicks.get("hv-save")!({}, cx);
  });
  assertClean("Save three times", run);
  assert.deepEqual(calls.filter((c) => c === "config.set"), ["config.set"]);
});

test("a task run() starts that fails shows plain words and logs the error (review of #60)", async () => {
  const p = popup([]);
  const logged: unknown[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => logged.push(args.join(" "));
  try {
    const run = await handle((cx) => p.run(cx, async () => {
      throw new Error("Invalid params: duplicate field `model`");
    }));
    assertClean("run()", run);
  } finally {
    console.error = error;
  }
  assert.equal(p.message?.text, "Something went wrong; try again");
  assert.ok(String(logged).includes("duplicate field"), "the raw error was not logged");
});

test("the footer's actions leave their cx alone once they have returned (review of #60)", async () => {
  // "Retry" while Earful can't be reached, and "Add the mic" on a layout without it.
  for (const state of ["unreachable", "no mic"]) {
    const p = popup([]);
    p.message = state === "unreachable" ? p.unreachable("") : { level: "info", text: "This layout has no mic", action: { label: "Add the mic", run: (cx: { spawn: (b: () => unknown) => void }) => p.placeMic(cx, { hidden: false }) } };
    rerender(p);
    const click = clicks.get("hv-footer-action-0");
    assert.ok(click, `no footer action for ${state}`);
    assertClean(`the footer action for ${state}`, await handle((cx) => click({}, cx)));
  }
});

test("“Try it” puts setup's window by the mic at herdr's zoom, at the size that fits (owner feedback)", async () => {
  // herdr's window at its size in window px; `at` is window px, but herdr scales the overlay's size by the zoom.
  for (const [width, height, zoom] of [[1280, 820, 1.5], [800, 500, 1.5], [1280, 820, 0.8]]) {
    const p = popup([]);
    p.viewport = { width, height };
    const opened: { at?: { x: number; y: number }; width?: number; height?: number }[] = [];
    const was = { openOverlay: live.openOverlay, settings: live.settings };
    live.openOverlay = (spec) => (opened.push(spec), "o-1");
    live.settings = () => ({ zoom });
    try {
      await handle((cx) => p.tryIt(cx));
    } finally {
      Object.assign(live, was);
    }
    assert.equal(opened.length, 1);
    const spec = opened[0];
    const want = coachAt({ width, height }, { mic: true, zoom });
    assert.deepEqual({ at: spec.at, width: spec.width, height: spec.height }, { at: { x: want.x, y: want.y }, width: want.width, height: want.height }, `${width}×${height} at ${zoom}`);
  }
});

test("Remove the mic and Add the mic say so in the footer, then the words go (review of #60)", async () => {
  const p = popup([]);
  const run = await handle((cx) => clicks.get("hv-remove-mic")!({}, cx));
  assert.equal(p.message?.text, "Mic removed ✓ · the key still dictates");
  fire(run);
  assert.equal(p.message, null);
  // A message that replaced it meanwhile stays.
  const again = await handle((cx) => clicks.get("hv-remove-mic")!({}, cx));
  p.message = { level: "error", text: "Couldn't copy" };
  fire(again);
  assert.equal(p.message?.text, "Couldn't copy");
});

test("a layout change that fails says so in plain words; herdr's own text goes to the log (review of #60)", async () => {
  const error = console.error;
  console.error = () => {};
  try {
    const run = live.run;
    live.run = () => {
      throw new Error("layout.set: invalid params: missing field `root` at line 1 column 2");
    };
    try {
      const p = popup([]);
      await handle((cx) => clicks.get("hv-remove-mic")!({}, cx));
      assert.equal(p.message?.text, "Couldn't change the layout; try again");
    } finally {
      live.run = run;
    }
    // The mod's own reason is plain words already, and says what to do.
    const layout = live.layout;
    live.layout = () => ({ content: {}, floating: [{ id: "herdr-voice-mic", content: { mod: "herdr-voice", props: {} } }] });
    try {
      const p = popup([]);
      await handle((cx) => clicks.get("hv-remove-mic")!({}, cx));
      assert.equal(p.message?.text, "Couldn't change the layout: this layout shows no terminals to put the mic over");
    } finally {
      live.layout = layout;
    }
  } finally {
    console.error = error;
  }
});

test("after a download, a failed reload says Couldn't reach Earful and nothing raw (review of #60)", async () => {
  const error = console.error;
  console.error = () => {};
  try {
    const p = popup([]);
    p.download = { id: "small", state: "downloading", received: 0, total: 1 };
    p.link.client.call = async () => {
      throw new Error("Invalid params: missing field `id`");
    };
    const run = newRun();
    p.onModels({ id: "small", state: "installed" }, asyncCx(run));
    await settle(run);
    assert.equal(p.message?.text, "Couldn't reach Earful");
  } finally {
    console.error = error;
  }
});

/** A connection that drops after it sent `method`: the call fails as rpc.js fails a pending call when it closes. */
function dropsAfterSending(p: { link: { client: { call: unknown } } }, method: string, sent: string[]) {
  const answer = p.link.client.call as (m: string, params: unknown) => Promise<unknown>;
  p.link.client.call = async (m: string, params: unknown) => {
    if (m !== method) return answer(m, params);
    sent.push(m);
    throw new EarfulError(CONNECTION_CLOSED, "the connection closed");
  };
}

test("Insert again whose connection drops once it was sent is never sent twice, and says to check the pane (#47)", async () => {
  const sent: string[] = [];
  const p = popup([]);
  dropsAfterSending(p, "result.deliver", sent);
  await handle((cx) => clicks.get("hv-insert")!({}, cx));
  assert.deepEqual(sent, ["result.deliver"]);
  assert.equal(p.message?.text, "Couldn't confirm the insert: check the pane before you insert again");
});

test("Save whose connection drops once it was sent is not sent again, and says it couldn't confirm it (#47)", async () => {
  const sent: string[] = [];
  const p = popup([]);
  dropsAfterSending(p, "config.set", sent);
  await handle((cx) => clicks.get("hv-save")!({}, cx));
  assert.deepEqual(sent, ["config.set"]);
  assert.equal(p.message?.text, "Couldn't confirm the save: check the settings and try again");
});

test("Copy whose connection drops is sent again on a new connection, and copies (#47)", async () => {
  const sent: string[] = [];
  const p = popup([]);
  dropsAfterSending(p, "result.copy", sent);
  const fresh = earful(sent);
  // The popup connects again (load) once the dropped connection was let go.
  p.load = async () => {
    p.link.client = fresh;
  };
  p.link.drop = () => {
    p.link.client = null;
  };
  const dead = p.link.client;
  dead.close = () => {
    dead.closed = true;
    p.link.client = null;
  };
  await handle((cx) => clicks.get("hv-copy")!({}, cx));
  assert.deepEqual(sent, ["result.copy", "result.copy"]);
  assert.equal(p.flashed, "copy");
});

// --- Drops of the popup's connection, against a stand-in Earful (#47 review) -------------------------------------

/** Waits until `ready()` holds, letting the popup's tasks and the stand-in Earful run meanwhile. */
async function until(ready: () => boolean, what: string) {
  for (let i = 0; i < 2_000; i++) {
    if (ready()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`never happened: ${what}`);
}

/** Popups the tests below opened: each closes after its test, before the next test's Earful takes over `live`. */
const opened: { link: { close: () => void } }[] = [];
// The drops these tests cause are logged (rpc.js); the log stays quiet here.
beforeEach(() => {
  mock.restoreAll();
  mock.method(console, "error", () => {});
});
afterEach(async () => {
  for (const p of opened.splice(0)) p.link.close();
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
});

/** A popup that loaded from `fake`, its connection open; `run` collects what its tasks do. */
async function connected(fake: FakeEarful) {
  live.checking = () => false;
  live.exec = fake.exec;
  live.connect = fake.connect;
  clicks.clear();
  const p = new Popup();
  opened.push(p);
  const run = newRun();
  p.init({}, asyncCx(run));
  p.handle = { is_focused: () => true, focus: () => {} };
  await until(() => Boolean(p.config && p.link.client && !p.loading), "the popup loaded");
  p.render(asyncCx(run));
  return { p, run };
}

/**
 * Clicks the button `id` as a person does. Its tasks are not waited for: one may read a new connection until it
 * closes; the tests wait for what they expect (`until`).
 */
async function click(p: { render: (cx: unknown) => unknown }, id: string) {
  rerender(p);
  const button = clicks.get(id);
  assert.ok(button, `no ${id}`);
  const { cx, end } = handlerCx(newRun());
  button({}, cx);
  end();
}

test("Copy that fails on three connections in a row still says so once the popup connected again (#47 review, finding 5)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  fake.dropAlways.add("result.copy");
  await click(p, "hv-copy");
  await until(() => fake.calls("result.copy").length === 3 && p.message?.text === "Couldn't reach Earful: the connection closed", "three tries, then it says so");
  await until(() => fake.sockets.length === 4 && Boolean(p.link.client) && !p.loading, "connected again");
  assert.equal(p.message?.text, "Couldn't reach Earful: the connection closed");
});

test("Save sent as the connection dropped: once connected again, it says Saved when the settings arrived (#47 review, finding 6)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  p.languageCode = "de";
  fake.dropOn.add("config.set");
  await click(p, "hv-save");
  await until(() => fake.sockets.length === 2 && Boolean(p.link.client) && !p.loading, "connected again");
  assert.equal(fake.calls("config.set").length, 1);
  assert.equal(p.unsaved(), false);
  assert.equal(p.message, null);
  assert.equal(p.flashed, "save");
});

test("Save sent as the connection dropped: when the settings did not arrive, it says it couldn't confirm, and they stay (#47 review, finding 6)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  p.languageCode = "de";
  fake.dropOn.add("config.set");
  fake.answers["config.set"] = () => ({});
  await click(p, "hv-save");
  await until(() => fake.sockets.length === 2 && Boolean(p.link.client) && !p.loading, "connected again");
  assert.equal(fake.calls("config.set").length, 1);
  assert.equal(p.languageCode, "de");
  assert.equal(p.message?.text, "Couldn't confirm the save: check the settings and try again");
});

test("Insert again sent as the connection dropped is never sent twice, and the warning stays once connected again (#47 review, finding 6)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  fake.dropOn.add("result.deliver");
  await click(p, "hv-insert");
  await until(() => fake.sockets.length === 2 && Boolean(p.link.client) && !p.loading, "connected again");
  assert.equal(fake.calls("result.deliver").length, 1);
  assert.equal(p.message?.text, "Couldn't confirm the insert: check the pane before you insert again");
});

test("a button that connects while the drop handler waits for `earful status` keeps its connection (#47 review, finding 4)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  let release = () => {};
  fake.statusGate = new Promise<void>((r) => (release = r));
  fake.open!.drop();
  await until(() => fake.commands.some((c) => c.endsWith("status --json")), "the drop handler asks for the status");
  await click(p, "hv-copy");
  await until(() => fake.calls("result.copy").length === 1 && p.flashed === "copy", "Copy on a new connection");
  release();
  fake.statusGate = null;
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.equal(fake.sockets.length, 2, "no third connection");
  assert.equal(fake.sockets[1].closed || fake.sockets[1].dropped, false);
});

test("an open microphone list stays open when a button connects again before the drop handler does (#47 review, finding 4)", async () => {
  const fake = new FakeEarful();
  fake.answers["devices.monitor"] = () => ({ test_id: `m-${fake.sockets.length}` });
  const { p } = await connected(fake);
  await p.link.showPicker(false, 0);
  assert.equal(p.picker.open, true);
  let release = () => {};
  fake.statusGate = new Promise<void>((r) => (release = r));
  fake.open!.drop();
  await until(() => fake.commands.some((c) => c.endsWith("status --json")), "the drop handler asks for the status");
  await click(p, "hv-copy");
  // The handler is told while the button still connects.
  await until(() => fake.sockets.length === 2, "the button connects");
  release();
  fake.statusGate = null;
  await until(() => fake.calls("devices.monitor").length === 2 && !p.loading, "the list's test runs on the new connection");
  assert.equal(p.picker.open, true);
  assert.equal(fake.calls("devices.monitor")[1].connection, 2);
});

test("a connection that drops right after it connects is made again more and more slowly, then left to Retry (#47 review, finding 7)", async () => {
  const fake = new FakeEarful();
  const { p, run } = await connected(fake);
  // Earful takes each new connection, then it drops before the settings are read.
  fake.dropAlways.add("config.get");
  fake.open!.drop();
  await until(() => p.message?.text === "Couldn't reach Earful: the connection keeps closing", "it gives up");
  const connections = fake.sockets.length;
  assert.ok(connections <= 7, `${connections} connections`);
  const waits = run.slept.filter((ms) => ms <= 5_000);
  assert.ok(waits.includes(250) && waits.includes(500) && waits.includes(1_000), `waits ${waits.join(", ")}`);
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.equal(fake.sockets.length, connections, "no connection after it gave up");
  // Retry starts over.
  fake.dropAlways.clear();
  await click(p, "hv-footer-action-0");
  await until(() => Boolean(p.link.client) && !p.loading, "Retry connects");
});

test("a connection that dropped soon after connecting, from a service that stopped, says Earful stopped (#47 review, finding 8)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  fake.status = "stopped";
  fake.open!.drop();
  await until(() => p.message?.text === "Couldn't reach Earful: it stopped", "it says so");
  assert.equal(fake.sockets.length, 1);
  assert.ok(p.message?.action, "with Retry");
});

test("a status that doesn't answer in time is not a stop: the popup connects again (#47 review, finding 3)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  fake.status = "timeout";
  fake.open!.drop();
  await until(() => fake.sockets.length === 2 && Boolean(p.link.client) && !p.loading, "connected again");
  assert.equal(p.message, null);
});

test("a model download asked for while the popup connects again is sent, and one whose reply was lost goes on (#47 review, finding 9)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  // The connection is gone; the download is asked for before the popup has connected again.
  p.link.client.close();
  const run = newRun();
  p.pickModel("small", asyncCx(run));
  await until(() => fake.calls("models.install").length === 1, "models.install sent on a new connection");
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  assert.equal(fake.calls("models.install").length, 1, "sent once: the connection it waited for does not ask as well");
  assert.equal(p.download?.id, "small");
  // Its reply is lost with the connection: the download is not called failed, and goes on.
  p.link.close();
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  const fake2 = new FakeEarful();
  const { p: q } = await connected(fake2);
  fake2.dropOn.add("models.install");
  q.pickModel("small", asyncCx(newRun()));
  await until(() => fake2.sockets.length === 2 && Boolean(q.link.client) && !q.loading, "connected again");
  assert.equal(q.download?.id, "small");
  assert.equal(q.message, null);
  // It finished while the connection was down: the new connection's model list says so.
  fake2.models = [{ id: "base", installed: true, selected: false }, { id: "small", installed: true, selected: true }];
  fake2.config = { ...fake2.config, model: "small" };
  fake2.open!.drop();
  await until(() => fake2.sockets.length === 3 && Boolean(q.link.client) && !q.loading && !q.download, "the download is over");
  assert.equal(q.model, "small");
  assert.equal(q.message, null);
});

test("a download whose reply was lost and which failed meanwhile ends with its failure once connected again (#69 review, note 3)", async () => {
  // Earful keeps no failure to read back: models.list only says the model is not installed. The popup asks again:
  // a download still running goes on (Earful's install does nothing then), an ended one starts again, and either
  // way the outcome comes as progress on the new connection.
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  fake.dropOn.add("models.install");
  p.pickModel("small", asyncCx(newRun()));
  await until(() => fake.sockets.length === 2 && Boolean(p.link.client) && !p.loading, "connected again");
  await until(() => fake.calls("models.install").length === 2, "the download asked for again");
  assert.equal(fake.calls("models.install")[1].connection, 2);
  assert.equal(p.download?.id, "small");
  fake.event("event.models", { id: "small", state: "failed", detail: "checksum mismatch", received_bytes: 0, total_bytes: 1 });
  await until(() => p.download === null, "the download is no longer shown");
  assert.match(p.message?.text ?? "", /^Couldn't download small\./);
});

test("stopping a model download while the popup connects again still stops it (#47 review, finding 9)", async () => {
  const fake = new FakeEarful();
  const { p } = await connected(fake);
  p.download = { id: "small", state: "downloading", received: 0, total: 1 };
  p.link.client.close();
  p.cancelDownload(asyncCx(newRun()));
  await until(() => fake.calls("models.cancel").length === 1, "models.cancel sent on a new connection");
  assert.equal(p.download, null);
});
