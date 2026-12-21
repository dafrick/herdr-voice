// Stand-ins for the modules herdr-app provides (herdr, gpui-kit, gpui-base, websocket), so the mod's views run in
// Node: import this before the view (popup.js, main.js). Every herdr function goes through `live`, which a test may
// swap; the views keep the functions they imported. Also the `cx` stand-ins: an async one, as `cx.spawn` gives, and a
// handler's, which herdr ends when the handler returns.
import { registerHooks } from "node:module";

/** An element: every builder method returns it; `id` and `on_click` are kept so the test can click by id. */
export type Clicks = Map<string, (e: unknown, cx: unknown) => void>;
export const clicks: Clicks = new Map();
/** The last `on_key_down` handler a render gave. */
export const ui: { keyDown: ((e: { key: string }, cx: unknown) => void) | null } = { keyDown: null };

function element(): unknown {
  let id: string | null = null;
  const self: unknown = new Proxy(function () {}, {
    get(_t, name) {
      if (name === "then") return undefined;
      if (name === "id") return (v: string) => ((id = v), self);
      if (name === "on_click") return (fn: (e: unknown, cx: unknown) => void) => (id && clicks.set(id, fn), self);
      if (name === "on_key_down") return (fn: (e: { key: string }, cx: unknown) => void) => ((ui.keyDown = fn), self);
      if (name === "when") return (on: unknown, fn: (el: unknown) => unknown) => (on ? fn(self) : self);
      if (name === "hover") return (fn: (s: unknown) => unknown) => (fn(self), self);
      return () => self;
    },
  });
  return self;
}

/** A text field's state: its value, and the handlers it was given (`submit` is Enter in an input). */
export class TextState {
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
export const layoutWithMic = { content: { tab: 0 }, floating: [{ id: "herdr-voice-mic", content: { mod: "herdr-voice", props: {} } }] };

type Fn = (...args: any[]) => any;
/** What each herdr function does; a test swaps an entry (and puts it back). */
export const live: Record<string, Fn> = {
  // While herdr checks a mod, views do nothing at init: no connection, no tasks. Tests that connect turn it off.
  checking: () => true,
  layout: () => layoutWithMic,
  run: () => undefined,
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  focused: () => ({ terminal: "t1" }),
  props: () => ({ view: "popup", section: "result" }),
  shared: (key: string) => (key === "layout" ? "mine" : null),
  setShared: () => {},
  connect: async () => null,
  panes: () => [],
  window: () => ({ visible: true }),
  notify: () => "o-toast",
  closeOverlay: () => {},
  openOverlay: () => "o-overlay",
  settings: () => ({ zoom: 1 }),
};
const via = (name: string) => (...args: unknown[]) => live[name](...args);
const herdr = {
  appHome: () => "/tmp/herdr-home",
  checking: via("checking"),
  closeOverlay: via("closeOverlay"),
  exec: via("exec"),
  focused: via("focused"),
  keys: () => [{ keys: "ctrl-space", action: "herdr-voice.toggle", section: "global" }],
  layout: via("layout"),
  layouts: () => [],
  notify: via("notify"),
  nextCommand: () => new Promise(() => {}),
  openOverlay: via("openOverlay"),
  panes: via("panes"),
  props: via("props"),
  readTextFile: async () => null,
  run: via("run"),
  setShared: via("setShared"),
  settings: via("settings"),
  shared: via("shared"),
  theme: () => new Proxy({}, { get: () => "#000000" }),
  window: via("window"),
  writeTextFile: async () => {},
};
/** gpui-kit's View: the mod's views extend it. */
class View {}
const stubs: Record<string, Record<string, unknown>> = {
  herdr,
  "gpui-kit": { View, div: element, svg: element },
  "gpui-base": { h_flex: element, v_flex: element, Input: { new: element }, Textarea: { new: element }, InputState: TextState, TextareaState: TextState },
  websocket: { WebSocket: { connect: (url: string) => live.connect(url) } },
};
(globalThis as Record<string, unknown>).__herdrStubs = stubs;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in stubs) return { url: `stub:${specifier}`, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("stub:")) return next(url, context);
    const name = url.slice("stub:".length);
    const source = `const s = globalThis.__herdrStubs[${JSON.stringify(name)}];\n${Object.keys(stubs[name]).map((k) => `export const ${k} = s[${JSON.stringify(k)}];`).join("\n")}`;
    return { format: "module", source, shortCircuit: true };
  },
});

// --- A cx that ends with its call --------------------------------------------------------------------------------

/** Uses of a handler's `cx` after the handler returned, and promises the popup started that failed. */
export interface Run {
  stale: string[];
  rejected: unknown[];
  tasks: Promise<unknown>[];
  /** `cx.timer.after` callbacks not run yet; `fire` runs them. */
  timers: ((cx: unknown) => void)[];
  /** The waits asked of `cx.sleep`, in ms. */
  slept: number[];
}

export const newRun = (): Run => ({ stale: [], rejected: [], tasks: [], timers: [], slept: [] });

/** Runs the timers set so far, as if their time had come. */
export function fire(run: Run) {
  for (const t of run.timers.splice(0)) t(asyncCx(run));
}

/** An async `cx`, as `cx.spawn` and `cx.timer` give: valid across awaits. Its tasks are kept so the test can wait. */
export function asyncCx(run: Run): Record<string, unknown> {
  const cx: Record<string, unknown> = {
    notify: () => {},
    stop_propagation: () => {},
    // Waits up to 5 s (backoff, polls) pass at once. Longer ones are timeouts (TIMEOUT_MS), which never end here:
    // a test's Earful answers or drops, it is never slow.
    sleep: (ms: number) => {
      run.slept.push(ms);
      return ms > 5_000 ? new Promise(() => {}) : new Promise<void>((r) => setImmediate(r));
    },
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
export function handlerCx(run: Run): { cx: Record<string, unknown>; end: () => void } {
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
export async function settle(run: Run): Promise<void> {
  for (let seen = -1; seen !== run.tasks.length; ) {
    seen = run.tasks.length;
    await Promise.all(run.tasks);
    await new Promise((r) => setImmediate(r));
  }
}

