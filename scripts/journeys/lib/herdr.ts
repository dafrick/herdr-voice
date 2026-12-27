// Drives one headless herdr-app through the vendored sandbox script (ADR 0021, design 2g): the flake's pinned
// herdr-app and herdr-core on their own Weston display, core and home, with the mods under test installed before the
// window starts. Every use of the sandbox script goes through here, so a change upstream is absorbed in one place.
//
// The real herdr on the machine is never touched: each sandbox has its own random name, its own herdr-core session in
// the runtime folder of scripts/dev.ts, and is always taken down at the end: by `stop`, or, when the process that
// started it dies first (a killed worker, Ctrl-C), by its watchdog (`dev.ts watch`, #158).
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { ownerFile, reapAll, sandboxPrefix } from "../../dev.ts";
import { explainDifference } from "./output.ts";
import { failuresDir } from "./projects.ts";

const exec = promisify(execFile);
const here = import.meta.dirname;
export const sandboxScript = join(here, "../sandbox/sandbox");
/** The layout journeys show: herdr's own `main`, with notifications drawn by journey-toast so they can be read. */
const layoutName = "journey";
/** Files `herdr-app check` writes into a mod folder; not part of the mod. */
const generated = new Set(["gpui-kit.d.ts", "jsconfig.json"]);

export interface Mod {
  /** The folder name under mods/, which is also the prefix of its commands (`<name>.<command>`). */
  name: string;
  dir: string;
  /**
   * A folder laid over the sandbox's copy of the mod, file by file: its journey hooks, which the released mod has
   * turned off (herdr-voice: `tests/journeys/overlay/lib/journey.js`).
   */
  overlay?: string;
}

/** How a journey's sandbox differs from the plain one. */
export interface StartOptions {
  /**
   * Floating blocks to add to the journey layout, by the id of the node they float over (`main`, herdr's tab
   * node). A mod with `"place": "none"`, such as herdr-voice's mic, shows only where a layout puts it.
   */
  floating?: Record<string, unknown[]>;
  /**
   * A folder put first on the window's PATH, so programs the mods run (`earful`) are found there. With it, the
   * window also gets its own XDG folders, so whatever the mods start keeps its files in the sandbox.
   */
  path?: string;
  /** Gives the window its own XDG folders under the sandbox without a PATH folder (implied by `path`). */
  isolate?: boolean;
  /** More environment for the window, set after the XDG folders (paths may name `{root}`, the sandbox folder). */
  env?: Record<string, string>;
  /** Merge each mod's suggested keys.json into the sandbox's keys (default true). */
  mergeKeys?: boolean;
  /** Values the mods share (`shared`) from the start, e.g. that a mod's setup has ended. */
  shared?: Record<string, unknown>;
  /** herdr-app's look (default "light"): a path in "dark" shows how the UI reads in the dark theme. */
  appearance?: "light" | "dark";
  /** herdr-app's own zoom (`app.zoom_in`, by 0.1; default 1): everything drawn larger, in the same window. */
  zoom?: number;
  /**
   * The display's scale (GPUI_X11_SCALE_FACTOR; default 1): everything drawn larger, and float `bounds` stay exact
   * (`windowPoint`), which they are not under `zoom`. herdr-app's window then no longer fits: its bottom row is cut.
   */
  scale?: number;
  /** The sandbox's name instead of a random one (tests of the fixture). */
  name?: string;
  /** Prepares the sandbox once its folders and environment are set, before the window starts (files mods find first). */
  prepare?: (herdr: Herdr) => void;
}

/** A notification as journey-toast records it while it is shown. */
export interface Note {
  id: string | null;
  title: string;
  body: string;
  level: string;
}

export interface Status {
  layout: string;
  overlays: string[];
  errors: string[];
  [key: string]: unknown;
}

interface LayoutNode {
  id?: string;
  children?: LayoutNode[];
  floating?: unknown[];
  [key: string]: unknown;
}

function findNode(node: LayoutNode, id: string): LayoutNode | null {
  if (node.id === id) return node;
  for (const c of node.children ?? []) {
    const found = findNode(c, id);
    if (found) return found;
  }
  return null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/**
 * How long the fixture and the matchers wait for something to show. A wait ends as soon as it shows, so this costs
 * nothing when a journey passes. It is long because on a loaded machine (several journey runs at once) a state can
 * take many seconds to show, and short enough that one that never comes fails well within the test's timeout.
 */
export const waitMs = 60_000;

/** The sandbox window's width in pixels (the Weston output, `sandbox/sandbox`), and its screenshots' (`encode`). */
export const windowWidth = 1400;
export const shotWidth = 1100;

function required(env: NodeJS.ProcessEnv, name: string, why: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is not set (${why}); run journeys through \`just journey-run\` in the dev shell`);
  return v;
}

async function which(cmd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await exec("sh", ["-c", 'command -v "$0"', cmd], { env }).catch(() => ({ stdout: "" }));
  if (!stdout.trim()) throw new Error(`${cmd} not found; run journeys in the dev shell (nix develop) on Linux`);
  return stdout.trim();
}

/** How `settle` decides that the window is still. */
export interface SettleOptions {
  /** Identical frames in a row after the first one. */
  repeats: number;
  /** ...that also span at least this long, so a slow capture under load cannot hide a short animation. */
  quietMs: number;
  /** Pause between two captures. */
  intervalMs: number;
  /** The ceiling: a window still changing after this long hangs (an endless animation, a busy loop). */
  timeoutMs: number;
}

/**
 * A ceiling high enough for a machine under heavy load (each capture then takes seconds), low enough that a window
 * that never stops changing fails within a minute.
 */
export const settleDefaults: SettleOptions = { repeats: 2, quietMs: 750, intervalMs: 250, timeoutMs: 60_000 };

/** What `settle` uses besides the capture: a clock, and how to explain the last change when it fails. */
export interface SettleDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  explain(before: string, after: string, name: string): string;
}

/**
 * What `settle` spent since the last `reset`: its captures and the pauses between them, for the opt-in step timing
 * (`JOURNEY_STEP_TIMING`, journey.ts). A measurement only; nothing asserts on it.
 */
export const settleTally = {
  captures: 0,
  captureMs: 0,
  pauses: 0,
  pauseMs: 0,
  reset() {
    this.captures = 0;
    this.captureMs = 0;
    this.pauses = 0;
    this.pauseMs = 0;
  },
};

const realSettleDeps: SettleDeps = { now: Date.now, sleep, explain: (a, b, name) => explainDifference(a, b, failuresDir(), name) };

/**
 * Where `settle` gets frames: `grab` writes the window's raw frame (BMP: full size, uncompressed) to a file; `encode` turns
 * one into the PNG screenshot. Each gets the time it may take, to bound the process it runs.
 */
export interface FrameSource {
  grab(raw: string, timeoutMs: number): Promise<void>;
  encode(raw: string, png: string, timeoutMs: number): Promise<void>;
}

/**
 * Grabs raw frames until the frame stopped changing, then encodes the last one into `file`: `repeats` identical
 * frames in a row spanning at least `quietMs`. Frames are compared raw and at full size, byte for byte, so pixel for
 * pixel; only the settled frame is encoded (and resized). Animations have then finished, however slow the machine.
 * This is a heuristic, not a guarantee: an animation that pauses for longer than the grabs span, or repeats at their
 * spacing, can look still. Throws after `timeoutMs`, saying how often and when the frame changed and where it
 * differed (`explainDifference`), or that a grab itself hung; `file` then holds the last frame.
 */
export async function settle(source: FrameSource, file: string, options: Partial<SettleOptions> = {}, deps: SettleDeps = realSettleDeps): Promise<void> {
  const o = { ...settleDefaults, ...options };
  const start = deps.now();
  const [raw, next, before] = ["raw", "next", "before"].map((k) => `${file}.${k}.bmp`);
  const beforePng = `${file}.before.png`;
  const changes: number[] = [];
  /** One step, raced against the ceiling: a hung grab fails here, not at the test's timeout. A grab is a capture. */
  const bounded = async (run: (left: number) => Promise<void>, left = Math.max(1, o.timeoutMs - (deps.now() - start)), capture = true) => {
    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the screenshot did not finish within the ${o.timeoutMs} ms ceiling`)), left);
    });
    const t0 = deps.now(); // timing: the opt-in step timing's measurement, never asserted
    try {
      await Promise.race([run(left), hung]);
    } finally {
      clearTimeout(timer);
      if (capture) {
        settleTally.captures++;
        settleTally.captureMs += deps.now() - t0; // timing: the opt-in step timing's measurement, never asserted
      }
    }
  };
  const grab = (out: string) => bounded((left) => source.grab(out, left));
  // The encode of the frame to keep gets a ceiling of its own: it also runs after the settle's ran out.
  const encode = (from: string, to: string) => bounded((left) => source.encode(from, to, left), o.timeoutMs, false);
  try {
    await grab(raw);
    let stillSince = deps.now();
    for (let same = 0; ; ) {
      if (same >= o.repeats && deps.now() - stillSince >= o.quietMs) break;
      if (deps.now() - start > o.timeoutMs) {
        let where = "";
        if (changes.length) {
          await encode(before, beforePng);
          await encode(raw, file);
          where = `; the last change: ${deps.explain(beforePng, file, `unsettled-${basename(dirname(file))}-${basename(file, ".png")}`)}`;
        }
        throw new Error(`the window did not settle within ${o.timeoutMs} ms: the frame changed ${changes.length} times, last ${changes.length ? `${changes.at(-1)} ms` : "never"} after the first capture${where}`);
      }
      const p0 = deps.now(); // timing: the opt-in step timing's measurement, never asserted
      await deps.sleep(o.intervalMs);
      settleTally.pauses++;
      settleTally.pauseMs += deps.now() - p0; // timing: the opt-in step timing's measurement, never asserted
      await grab(next);
      if (readFileSync(raw).equals(readFileSync(next))) {
        same++;
      } else {
        same = 0;
        changes.push(deps.now() - start);
        renameSync(raw, before);
        stillSince = deps.now();
      }
      renameSync(next, raw);
    }
    await encode(raw, file);
  } catch (e) {
    // The last frame, for the report: what kept changing, or what was on screen when a grab hung.
    if (existsSync(raw) && !existsSync(file)) await encode(raw, file).catch(() => {});
    throw e;
  } finally {
    for (const f of [raw, next, before, beforePng]) rmSync(f, { force: true });
  }
}

/**
 * Runs a command with a time limit and returns its exit status and output without failing. A command still running
 * after `timeoutMs` is killed and reported by name, so a hang fails within the limit instead of at the test's
 * timeout.
 */
export async function runBounded(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(cmd, args, { env, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string; message: string };
    if (err.killed) {
      const stderr = `${[basename(cmd), ...args].join(" ")} did not finish within ${timeoutMs} ms${err.stderr ? `\n${err.stderr}` : ""}`;
      return { code: 124, stdout: err.stdout ?? "", stderr };
    }
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr || err.message };
  }
}

export class Herdr {
  readonly name: string;
  readonly root: string;
  readonly home: string;
  /** The environment the window runs with; programs the fixture starts for it (Earful) use it too. */
  readonly env: NodeJS.ProcessEnv;
  private started = false;
  /** Stops the sandbox if this process dies before `stop` (`dev.ts watch`). */
  private watchdog: ChildProcess | null = null;
  /** The sandbox's own runtime folder, when it has one (`isolate`). */
  runtime: string | null = null;
  /** The display's scale (`StartOptions.scale`). */
  scale = 1;

  /** A point herdr-app names (a float's `bounds`) in window pixels, where `click` and `move` take it. */
  windowPoint(x: number, y: number): [number, number] {
    return [Math.round(x * this.scale), Math.round(y * this.scale)];
  }

  /** A point herdr-app names in the pixels of the screenshot, which is scaled to `shotWidth` (a picture's `pointer`). */
  shotPoint(x: number, y: number): [number, number] {
    const k = (this.scale * shotWidth) / windowWidth;
    return [Math.round(x * k), Math.round(y * k)];
  }

  private constructor(name: string, env: NodeJS.ProcessEnv) {
    this.name = name;
    this.root = `/var/tmp/herdr-app-${name}`;
    this.home = join(this.root, "home");
    this.env = env;
  }

  /** Starts a fresh sandbox with `mods` installed and the journey layout shown. */
  static async start(mods: Mod[], base: NodeJS.ProcessEnv = process.env, options: StartOptions = {}): Promise<Herdr> {
    if (process.platform !== "linux") throw new Error("journeys run on Linux only (ADR 0021); on macOS and Windows use the dev container");
    required(base, "XDG_RUNTIME_DIR", "set by scripts/dev.ts, so the sandbox core has its own socket folder");
    const app = await which("herdr-app", base);
    const core = await which("herdr-core", base);
    const name = options.name ?? `${sandboxPrefix}${randomBytes(4).toString("hex")}`;
    const env: NodeJS.ProcessEnv = {
      ...base,
      HERDR_APP_SANDBOX: name,
      HERDR_APP_BIN: app,
      HERDR_CORE_DIRS: dirname(core),
      // Never update or phone home: a dead address for releases, updates off, no telemetry.
      HERDR_RELEASES_URL: "http://127.0.0.1:9",
      HERDR_APP_NO_UPDATE: "1",
      DO_NOT_TRACK: "1",
      HERDR_TELEMETRY: "0",
      // Lavapipe, so rendering is the same on every machine and needs no GPU.
      VK_ICD_FILENAMES: required(base, "EARFUL_JOURNEY_VK_ICD", "the dev shell sets it to Mesa's lavapipe on Linux"),
      // sandbox-input.py's python-xlib, at the version pinned there.
      UV_CONSTRAINT: join(here, "../sandbox/uv-constraints.txt"),
    };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    // herdr-app's size is the journey's (`zoom`, `scale`), never the person's display scale.
    delete env.GPUI_X11_SCALE_FACTOR;
    // Inside a git hook (pre-push runs `just check`) git exports GIT_DIR and friends; the sandbox must not see this
    // repository through them (herdr would show its branch in the sidebar).
    for (const k of Object.keys(env)) if (k.startsWith("GIT_") && k !== "GIT_EXEC_PATH") delete env[k];
    const h = new Herdr(name, env);
    if (options.scale !== undefined) {
      if (!(options.scale >= 1 && options.scale <= 4)) throw new Error(`scale ${options.scale}: give 1 to 4`);
      h.scale = options.scale;
      env.GPUI_X11_SCALE_FACTOR = String(options.scale);
    }
    env.HERDR_APP_SANDBOX_USER_HOME = join(h.root, "user-home");
    // Claimed with one mkdir, which fails if the folder exists: two runs can never share a sandbox, however they
    // interleave. Everything else that is per sandbox follows from its name: the core's session and socket, the
    // Weston socket, the runtime folder; Weston picks a free X display itself (see `diagnostics`).
    try {
      mkdirSync(h.root, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${h.root} exists already; run \`just dev-clean\``);
      throw e;
    }
    try {
      await h.install(mods, app, options.shared ?? {}, options.appearance ?? "light");
      if (options.path || options.isolate) h.isolate(options.path);
      for (const [k, v] of Object.entries(options.env ?? {})) env[k] = v.replaceAll("{root}", h.root);
      options.prepare?.(h);
    } catch (e) {
      rmSync(h.root, { recursive: true, force: true });
      if (h.runtime) rmSync(h.runtime, { recursive: true, force: true });
      throw e;
    }
    // Before anything runs, and after `isolate`, so the watchdog stops the sandbox with its own environment.
    h.watch();
    h.started = true;
    try {
      await h.sandbox(["up"]);
      if (options.mergeKeys !== false) await h.mergeKeys(mods);
      await h.showJourneyLayout(options.floating ?? {});
      if (options.zoom !== undefined) await h.zoomTo(options.zoom);
      await h.waitForMods(mods, options.floating ?? {});
    } catch (e) {
      // The sandbox folder goes with stop(), so read what explains the failure first.
      const why = h.diagnostics();
      await h.stop().catch(() => {});
      throw new Error(`${(e as Error).message}\n${why}`);
    }
    return h;
  }

  /**
   * The home before the first start: the mods under test, the welcome done, updates and sounds off, the light look
   * unless `appearance` says dark, and `shared` values.
   */
  private async install(mods: Mod[], app: string, shared: Record<string, unknown>, appearance: "light" | "dark"): Promise<void> {
    const { stdout } = await exec(app, ["--version"], { env: this.env });
    const version = stdout.trim().split(/\s+/).pop()!;
    mkdirSync(join(this.home, "mods"), { recursive: true });
    // So `just dev-clean` stops only this working tree's leftovers (scripts/dev.ts).
    writeFileSync(join(this.root, ownerFile), required(this.env, "HERDR_VOICE_DEV_DIR", "set by scripts/dev.ts"));
    for (const m of mods) {
      cpSync(m.dir, join(this.home, "mods", m.name), { recursive: true, filter: (src) => !generated.has(src.split("/").pop()!) });
      if (m.overlay) cpSync(m.overlay, join(this.home, "mods", m.name), { recursive: true });
    }
    const json = (file: string, value: unknown) => writeFileSync(join(this.home, file), `${JSON.stringify(value, null, 2)}\n`);
    json("shared.json", { "frame.welcomed": "skipped", ...shared });
    json("settings.json", { appearance, updates: "off", sounds: { enabled: false } });
    json("update-notes.json", { last_run: version, presented: [] });
  }

  /**
   * Puts `path` first on the window's PATH and gives the window its own XDG folders under the sandbox, so what the
   * mods start (Earful) never sees the dev folder's or the person's files. The runtime folder holds sockets, whose
   * paths are limited to 107 bytes, so it is a short folder beside the dev runtime folder instead.
   */
  private isolate(path?: string): void {
    const xdg = join(this.root, "xdg");
    const run = join(required(this.env, "XDG_RUNTIME_DIR", "set by scripts/dev.ts"), this.name);
    for (const d of ["config", "data", "cache"]) mkdirSync(join(xdg, d), { recursive: true });
    mkdirSync(run, { mode: 0o700 });
    chmodSync(run, 0o700);
    this.runtime = run;
    Object.assign(this.env, {
      PATH: path ? `${path}:${this.env.PATH ?? ""}` : (this.env.PATH ?? ""),
      XDG_CONFIG_HOME: join(xdg, "config"),
      XDG_DATA_HOME: join(xdg, "data"),
      XDG_CACHE_HOME: join(xdg, "cache"),
      XDG_RUNTIME_DIR: run,
    });
  }

  /**
   * Adds each mod's suggested keys (its `keys.json`) to the sandbox's keys, as a person installing it would. The
   * window writes its default keys.json on start, so this runs after `up`; keys apply live.
   */
  private async mergeKeys(mods: Mod[]): Promise<void> {
    const file = join(this.home, "keys.json");
    const suggested = mods.map((m) => join(m.dir, "keys.json")).filter((f) => existsSync(f));
    if (!suggested.length) return;
    await this.waitFor(() => existsSync(file), waitMs, "herdr-app to write keys.json");
    const keys = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
    for (const f of suggested) {
      for (const [section, bindings] of Object.entries(JSON.parse(readFileSync(f, "utf8")) as Record<string, Record<string, unknown>>)) {
        keys[section] = { ...(keys[section] ?? {}), ...bindings };
      }
    }
    writeFileSync(file, `${JSON.stringify(keys, null, 2)}\n`);
  }

  /**
   * Switches to the journey layout: herdr's `main` with notifications drawn by journey-toast, herdr's own toast
   * plus a record of what is shown, so `toShowNote` can read it. Herdr writes `main` on start, so this runs after.
   */
  private async showJourneyLayout(floating: Record<string, unknown[]>): Promise<void> {
    const toast = join(this.home, "mods/journey-toast");
    mkdirSync(toast, { recursive: true });
    cpSync(join(this.home, "mods/toast/main.js"), join(toast, "toast.js"));
    cpSync(join(here, "../herdr-mods/journey-toast/mod.json"), join(toast, "mod.json"));
    cpSync(join(here, "../herdr-mods/journey-toast/main.js"), join(toast, "main.js"));
    const main = JSON.parse(readFileSync(join(this.home, "layouts/main.json"), "utf8")) as LayoutNode;
    for (const [id, blocks] of Object.entries(floating)) {
      const node = findNode(main, id);
      if (!node) throw new Error(`the journey layout has no node "${id}" to float blocks over`);
      node.floating = [...(node.floating ?? []), ...blocks];
    }
    writeFileSync(join(this.home, `layouts/${layoutName}.json`), `${JSON.stringify({ ...main, toast: "journey-toast" }, null, 2)}\n`);
    await this.do("layout.switch", { name: layoutName });
    await this.waitFor(async () => (await this.status()).layout === layoutName, waitMs, "the journey layout to show");
    const errors = (await this.status()).errors;
    if (errors.length) throw new Error(`herdr-app reports errors after start:\n${errors.join("\n")}`);
  }

  /**
   * Waits until each installed mod that docks a view is shown. herdr docks it after the layout switch, and under
   * load that can take seconds; a screenshot taken before would miss it. A `<mod>.<command>` reaches shown copies
   * only, so the probe `<mod>.journey-ready` is accepted once the copy is shown (mods ignore commands they do not
   * know). Mods with no `main.js`, or with `"place": "none"` that the journey does not float, are not waited for.
   */
  private async waitForMods(mods: Mod[], floating: Record<string, unknown[]>): Promise<void> {
    const floated = JSON.stringify(floating);
    for (const m of mods) {
      const dir = join(this.home, "mods", m.name);
      if (!existsSync(join(dir, "main.js"))) continue;
      let place = "right";
      try {
        place = (JSON.parse(readFileSync(join(dir, "mod.json"), "utf8")) as { place?: string }).place ?? place;
      } catch {
        // no mod.json: herdr docks it by default
      }
      if (place === "none" && !floated.includes(JSON.stringify(m.name))) continue;
      await this.waitFor(async () => {
        const r = await this.run(["do", `${m.name}.journey-ready`, "{}"]);
        return r.code === 0 && !r.stdout.includes('"error"');
      }, 2 * waitMs, `mod ${m.name} to show`);
    }
  }

  /**
   * Runs the sandbox script; returns its exit status and output without failing. Each call is bounded (`waitMs`;
   * `up` waits for Weston and then the window, up to 60 s each in the script).
   */
  private async run(args: string[], timeoutMs = args[0] === "up" ? 3 * waitMs : waitMs): Promise<{ code: number; stdout: string; stderr: string }> {
    return runBounded(sandboxScript, args, this.env, timeoutMs);
  }

  /** Runs the sandbox script and returns what it printed; fails with its output when it fails. */
  async sandbox(args: string[], timeoutMs?: number): Promise<string> {
    const r = await this.run(args, timeoutMs);
    if (r.code === 0) return r.stdout;
    // `up` prints the window's log on stdout when the window dies, and the reason on stderr.
    const output = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`sandbox ${args.join(" ")} failed: ${output}`);
  }

  /**
   * Runs an app command (`herdr-app do`), such as `layout.switch` or a mod's `<mod>.<command>`. A mod's command is
   * unknown until the mod has loaded after the start, so that one is retried for a while (`waitMs`).
   */
  async do(command: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      // `do` prints its result or {"error": ...} as JSON, and exits 1 on an error.
      const r = await this.run(["do", command, JSON.stringify(args)]);
      let out: { error?: unknown };
      try {
        out = JSON.parse(r.stdout) as { error?: unknown };
      } catch {
        throw new Error(`herdr-app do ${command}: ${(r.stdout + r.stderr).trim()}`);
      }
      if (r.code === 0 && !(out && typeof out === "object" && "error" in out)) return out;
      const error = String(out?.error ?? r.stderr);
      if (!(command.includes(".") && error.startsWith("unknown command") && Date.now() < deadline)) {
        throw new Error(`herdr-app do ${command}: ${error}`);
      }
      await sleep(200);
    }
  }

  /** Runs `hc` against the sandbox's core and returns what it printed. */
  async hc(args: string[]): Promise<string> {
    return this.sandbox(["hc", ...args]);
  }

  /** The visible text of a terminal (`hc read`), its lines trimmed at the end. */
  async terminalText(terminal: string): Promise<string> {
    return (await this.hc(["read", terminal])).split("\n").map((l) => l.trimEnd()).join("\n");
  }

  async status(): Promise<Status> {
    return JSON.parse(await this.sandbox(["status"])) as Status;
  }

  /** Clicks at window pixels (button 1 left, 3 right). */
  async click(x: number, y: number, button = 1): Promise<void> {
    await this.sandbox(["click", String(x), String(y), String(button)]);
  }

  async type(text: string): Promise<void> {
    await this.sandbox(["type", text]);
  }

  /** Presses one key with modifiers held, e.g. `key("l", "Control_L")`. */
  async key(keysym: string, ...mods: string[]): Promise<void> {
    await this.sandbox(["key", keysym, ...mods]);
  }

  /**
   * Closes the open notes for which `which` is true, for good: journey-toast holds every note open (posting it again
   * when herdr's 5 s timeout closes it) until it gets `journey-toast.release-<id>`.
   */
  async releaseNotes(which: (n: Note) => boolean): Promise<void> {
    for (const n of this.notes().filter(which)) if (n.id) await this.do(`journey-toast.release-${n.id}`);
    await this.waitFor(() => !this.notes().some(which), waitMs, "released notes to close");
  }

  /** A value from the sandbox's shared state (what mods share with `setShared`), or undefined. */
  shared(key: string): unknown {
    try {
      return (JSON.parse(readFileSync(join(this.home, "shared.json"), "utf8")) as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  }

  /** The notifications shown now. */
  notes(): Note[] {
    try {
      const shared = JSON.parse(readFileSync(join(this.home, "shared.json"), "utf8")) as Record<string, unknown>;
      return (shared["journey.notes"] as Note[] | undefined) ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Saves a screenshot of the window once it has settled (`settle`). Fails if the window never settles, naming what
   * kept changing, with the last two frames saved under .dev/journeys/failures/; the last one stays in `file`.
   */
  async shot(file: string, options: Partial<SettleOptions> = {}): Promise<void> {
    mkdirSync(dirname(file), { recursive: true });
    const source: FrameSource = {
      grab: (raw, timeoutMs) => this.sandbox(["grab", raw], timeoutMs).then(() => {}),
      encode: (raw, png, timeoutMs) => this.sandbox(["encode", raw, png], timeoutMs).then(() => {}),
    };
    await settle(source, file, options);
  }

  /**
   * What explains a failure, for the CI log: the window's process, and the end of the window's and Weston's logs.
   * Read it before stop(), which deletes the sandbox folder.
   */
  diagnostics(lines = 40): string {
    const tail = (file: string) => {
      try {
        const text = readFileSync(join(this.root, file), "utf8").trimEnd();
        return text ? text.split("\n").slice(-lines).join("\n") : "(empty)";
      } catch {
        return "(missing)";
      }
    };
    let window = "no pid file";
    if (existsSync(join(this.root, "pid"))) {
      const pid = readFileSync(join(this.root, "pid"), "utf8").trim();
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        window = `pid ${pid}, state ${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]}`;
      } catch {
        window = `pid ${pid}, not running`;
      }
    }
    return [
      `--- herdr sandbox ${this.name} diagnostics`,
      `window: ${window}`,
      // Weston takes a free X display itself: a lock file, then the display's abstract socket, which only one process
      // can hold. It logs "failed to bind" for each display it finds taken on the way; this is the one it took.
      `display: ${tail("display")}`,
      `--- app.log (last ${lines} lines)`,
      tail("app.log"),
      `--- weston.log (last ${lines} lines)`,
      tail("weston.log"),
      "--- end of diagnostics",
    ].join("\n");
  }

  /** Zooms herdr-app in (`app.zoom_in`) until its zoom is `zoom`; fails when it stops short or passes it. */
  async zoomTo(zoom: number): Promise<void> {
    const now = async () => (await this.status()).zoom as number;
    for (let was = await now(); was < zoom - 1e-6; ) {
      await this.do("app.zoom_in");
      let next = was;
      await this.waitFor(async () => (next = await now()) !== was, 5_000, "herdr-app to zoom in").catch(() => {});
      if (next === was) throw new Error(`herdr-app zooms to at most ${was}; asked for ${zoom}`);
      was = next;
    }
    const got = await now();
    if (Math.abs(got - zoom) > 1e-6) throw new Error(`herdr-app zooms by 0.1; ${zoom} is not a step (it went to ${got})`);
  }

  /** Polls `ok` until it returns true; fails after `timeoutMs` naming what it waited for. */
  async waitFor(ok: () => Promise<boolean> | boolean, timeoutMs: number, what: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await ok())) {
      if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
      await sleep(100);
    }
  }

  /**
   * Starts the sandbox's watchdog: `dev.ts watch` in a session of its own, so Ctrl-C does not reach it, reading a
   * pipe only this process holds. When this process dies before `stop`, the pipe ends and the watchdog stops the
   * sandbox. It holds no reference, so it never keeps this process alive.
   */
  private watch(): void {
    const dog = spawn(process.execPath, [join(here, "../../dev.ts"), "watch", this.name, ...(this.runtime ? [this.runtime] : [])], { env: { ...this.env }, detached: true, stdio: ["pipe", "ignore", "ignore"] });
    dog.on("error", () => {});
    dog.stdin?.on("error", () => {});
    dog.unref();
    (dog.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    this.watchdog = dog;
  }

  /** Ends the watchdog once the sandbox is gone: it finds nothing to stop and exits. */
  private async unwatch(): Promise<void> {
    const dog = this.watchdog;
    this.watchdog = null;
    if (!dog || dog.exitCode !== null || dog.signalCode !== null) return;
    const exited = new Promise((r) => dog.once("exit", r));
    dog.stdin?.end();
    if ((await Promise.race([exited.then(() => true), sleep(waitMs).then(() => false)])) === false) dog.kill("SIGKILL");
  }

  /**
   * Stops the window, its core and its display, and deletes the sandbox. Safe to call twice. The script's `down`
   * finds the window by its pid file; a window that died while starting leaves its core client behind, so every
   * process that still carries this sandbox's home or core session is stopped too, killed if it ignores SIGTERM.
   * Fails when one would not stop or the folder would not go.
   */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    // `down` can fail to delete the folder while the closing window still writes to it; the folder goes below.
    const down = await this.sandbox(["down"]).then(() => null, (e: Error) => e);
    const left = await reapAll(this.home, this.name);
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (this.runtime) rmSync(this.runtime, { recursive: true, force: true });
    await this.unwatch();
    if (left > 0) throw new Error(`${left} process${left === 1 ? "" : "es"} of sandbox ${this.name} would not stop`);
    if (existsSync(this.root)) throw down ?? new Error(`could not delete ${this.root}`);
  }
}
