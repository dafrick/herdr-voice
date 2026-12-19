// The popup's handlers never use their `cx` once they have returned (review of #60). herdr's `cx` is valid only for
// the call that produced it: kept across an await it throws "cx is no longer valid", which rc.2's Save showed on real
// hardware. Here popup.js runs in Node against stand-ins for herdr, gpui-kit, gpui-base and websocket. Its render
// collects every click handler, and each one, every key the popup answers and the recording limit's Enter run with a
// `cx` that throws once the handler has returned. Work that awaits must take the `cx` of `cx.spawn`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// --- Stand-ins for the modules herdr provides -------------------------------------------------------------------

/** An element: every builder method returns it; `id` and `on_click` are kept so the test can click by id. */
type Clicks = Map<string, (e: unknown, cx: unknown) => void>;
const clicks: Clicks = new Map();
let keyDown: ((e: { key: string }, cx: unknown) => void) | null = null;

function element(): unknown {
  let id: string | null = null;
  const self: unknown = new Proxy(function () {}, {
    get(_t, name) {
      if (name === "then") return undefined;
      if (name === "id") return (v: string) => ((id = v), self);
      if (name === "on_click") return (fn: (e: unknown, cx: unknown) => void) => (id && clicks.set(id, fn), self);
      if (name === "on_key_down") return (fn: (e: { key: string }, cx: unknown) => void) => ((keyDown = fn), self);
      if (name === "when") return (on: unknown, fn: (el: unknown) => unknown) => (on ? fn(self) : self);
      if (name === "hover") return (fn: (s: unknown) => unknown) => (fn(self), self);
      return () => self;
    },
  });
  return self;
}

/** A text field's state: its value, and the handlers it was given (`submit` is Enter in an input). */
class TextState {
  text: string;
  handlers: Record<string, (e: unknown, cx: unknown) => void> = {};
  constructor(options: { value?: string } = {}) {
    this.text = options.value ?? "";
  }
  static new(options?: { value?: string }) {
    return new TextState(options);
  }
  value() {
    return this.text;
  }
  set_value(v: string) {
    this.text = v;
  }
  on(event: string, fn: (e: unknown, cx: unknown) => void) {
    this.handlers[event] = fn;
    return true;
  }
  focus() {}
  blur() {}
  release() {
    return true;
  }
}

/** A layout of the person's own, its tab node with the mic. */
const layoutWithMic = { content: { tab: 0 }, floating: [{ id: "herdr-voice-mic", content: { mod: "herdr-voice", props: {} } }] };
/** What `layout()` and `run()` do; a test may swap them (popup.js keeps the functions it imported). */
const live = {
  layout: (): unknown => layoutWithMic,
  run: (..._args: unknown[]): unknown => undefined,
};
const herdr = {
  appHome: () => "/tmp/herdr-home",
  checking: () => true,
  closeOverlay: () => {},
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  focused: () => ({ terminal: "t1" }),
  keys: () => [{ keys: "ctrl-space", action: "herdr-voice.toggle", section: "global" }],
  layout: () => live.layout(),
  layouts: () => [],
  nextCommand: () => new Promise(() => {}),
  openOverlay: () => {},
  props: () => ({ view: "popup", section: "result" }),
  readTextFile: async () => null,
  run: (...args: unknown[]) => live.run(...args),
  setShared: () => {},
  shared: (key: string) => (key === "layout" ? "mine" : null),
  theme: () => new Proxy({}, { get: () => "#000000" }),
  writeTextFile: async () => {},
};
const stubs: Record<string, Record<string, unknown>> = {
  herdr,
  "gpui-kit": { div: element, svg: element },
  "gpui-base": { h_flex: element, v_flex: element, Input: { new: element }, Textarea: { new: element }, InputState: TextState, TextareaState: TextState },
  websocket: { WebSocket: { connect: async () => null } },
};
(globalThis as Record<string, unknown>).__popupStubs = stubs;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in stubs) return { url: `stub:${specifier}`, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("stub:")) return next(url, context);
    const name = url.slice("stub:".length);
    const source = `const s = globalThis.__popupStubs[${JSON.stringify(name)}];\n${Object.keys(stubs[name]).map((k) => `export const ${k} = s[${JSON.stringify(k)}];`).join("\n")}`;
    return { format: "module", source, shortCircuit: true };
  },
});
// @ts-expect-error -- the mod is plain JavaScript without types
const { Popup } = await import("../../mod/popup.js");

// --- A cx that ends with its call --------------------------------------------------------------------------------

/** Uses of a handler's `cx` after the handler returned, and promises the popup started that failed. */
interface Run {
  stale: string[];
  rejected: unknown[];
  tasks: Promise<unknown>[];
  /** `cx.timer.after` callbacks not run yet; `fire` runs them. */
  timers: ((cx: unknown) => void)[];
}

const newRun = (): Run => ({ stale: [], rejected: [], tasks: [], timers: [] });

/** Runs the timers set so far, as if their time had come. */
function fire(run: Run) {
  for (const t of run.timers.splice(0)) t(asyncCx(run));
}

/** An async `cx`, as `cx.spawn` and `cx.timer` give: valid across awaits. Its tasks are kept so the test can wait. */
function asyncCx(run: Run): Record<string, unknown> {
  const cx: Record<string, unknown> = {
    notify: () => {},
    stop_propagation: () => {},
    sleep: async () => {},
    focus_handle: () => ({ is_focused: () => true, focus: () => {} }),
    spawn: (body: (cx: unknown) => unknown) => {
      const task = Promise.resolve().then(() => body(asyncCx(run)));
      run.tasks.push(task.catch((e) => run.rejected.push(e)));
      return {};
    },
    timer: { after: (_ms: number, fn: (cx: unknown) => void) => (run.timers.push(fn), {}), every: () => ({}) },
  };
  return cx;
}

/** A handler's `cx`: the same, but every use after `end()` is recorded as stale, and throws as herdr's does. */
function handlerCx(run: Run): { cx: Record<string, unknown>; end: () => void } {
  let ended = false;
  const inner = asyncCx(run);
  const guard = (name: string, value: unknown): unknown => {
    if (typeof value === "function") {
      return (...args: unknown[]) => {
        if (ended) {
          run.stale.push(name);
          throw new Error("cx is no longer valid: it was captured during an earlier call and used later.");
        }
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    }
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, guard(`${name}.${k}`, v)]));
    return value;
  };
  const cx = Object.fromEntries(Object.entries(inner).map(([k, v]) => [k, guard(k, v)]));
  return { cx, end: () => (ended = true) };
}

/** Waits until every task the popup started has ended, including tasks those tasks started. */
async function settle(run: Run): Promise<void> {
  for (let seen = -1; seen !== run.tasks.length; ) {
    seen = run.tasks.length;
    await Promise.all(run.tasks);
    await new Promise((r) => setImmediate(r));
  }
}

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
  keyDown = null;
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
    const down = keyDown!;
    assertClean(`the key ${key}`, await handle((cx) => down({ key }, cx)));
  }
});

test("Save from a click, Enter or the recording limit saves once and says Saved ✓", async () => {
  for (const how of ["click", "enter", "limit"] as const) {
    const calls: string[] = [];
    const p = popup(calls);
    const run = await handle((cx) => {
      if (how === "click") clicks.get("hv-save")!({}, cx);
      else if (how === "enter") keyDown!({ key: "enter" }, cx);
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
      else if (how === "enter") keyDown!({ key: "enter" }, cx);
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
