// Drives one headless herdr-app through the vendored sandbox script (ADR 0018, design 2g): the flake's pinned
// herdr-app and herdr-core on their own Weston display, core and home, with the mods under test installed before the
// window starts. Every use of the sandbox script goes through here, so a change upstream is absorbed in one place.
//
// The real herdr on the machine is never touched: each sandbox has its own random name, its own herdr-core session in
// the runtime folder of scripts/dev.ts, and is always taken down at the end.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ownerFile, reap, sandboxPrefix } from "../../dev.ts";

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

export class Herdr {
  readonly name: string;
  readonly root: string;
  readonly home: string;
  /** The environment the window runs with; programs the fixture starts for it (Earful) use it too. */
  readonly env: NodeJS.ProcessEnv;
  private started = false;
  /** The sandbox's own runtime folder, when it has one (`isolate`). */
  runtime: string | null = null;

  private constructor(name: string, env: NodeJS.ProcessEnv) {
    this.name = name;
    this.root = `/var/tmp/herdr-app-${name}`;
    this.home = join(this.root, "home");
    this.env = env;
  }

  /** Starts a fresh sandbox with `mods` installed and the journey layout shown. */
  static async start(mods: Mod[], base: NodeJS.ProcessEnv = process.env, options: StartOptions = {}): Promise<Herdr> {
    if (process.platform !== "linux") throw new Error("journeys run on Linux only (ADR 0018); on macOS and Windows use the dev container");
    required(base, "XDG_RUNTIME_DIR", "set by scripts/dev.ts, so the sandbox core has its own socket folder");
    const app = await which("herdr-app", base);
    const core = await which("herdr-core", base);
    const name = `${sandboxPrefix}${randomBytes(4).toString("hex")}`;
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
      // Tells mods they run in a journey sandbox; a mod's journey hooks need it (herdr-voice: with props.journey).
      HERDR_JOURNEY_SANDBOX: "1",
      // Lavapipe, so rendering is the same on every machine and needs no GPU.
      VK_ICD_FILENAMES: required(base, "EARFUL_JOURNEY_VK_ICD", "the dev shell sets it to Mesa's lavapipe on Linux"),
      // sandbox-input.py's python-xlib, at the version pinned there.
      UV_CONSTRAINT: join(here, "../sandbox/uv-constraints.txt"),
    };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    // Inside a git hook (pre-push runs `just check`) git exports GIT_DIR and friends; the sandbox must not see this
    // repository through them (herdr would show its branch in the sidebar).
    for (const k of Object.keys(env)) if (k.startsWith("GIT_") && k !== "GIT_EXEC_PATH") delete env[k];
    const h = new Herdr(name, env);
    env.HERDR_APP_SANDBOX_USER_HOME = join(h.root, "user-home");
    if (existsSync(h.root)) throw new Error(`${h.root} exists already; run \`just dev-clean\``);
    try {
      await h.install(mods, app);
      if (options.path || options.isolate) h.isolate(options.path);
      for (const [k, v] of Object.entries(options.env ?? {})) env[k] = v.replaceAll("{root}", h.root);
    } catch (e) {
      rmSync(h.root, { recursive: true, force: true });
      throw e;
    }
    h.started = true;
    try {
      await h.sandbox(["up"]);
      if (options.mergeKeys !== false) await h.mergeKeys(mods);
      await h.showJourneyLayout(options.floating ?? {});
      await h.waitForMods(mods, options.floating ?? {});
    } catch (e) {
      // The sandbox folder goes with stop(), so read what explains the failure first.
      const why = h.diagnostics();
      await h.stop().catch(() => {});
      throw new Error(`${(e as Error).message}\n${why}`);
    }
    return h;
  }

  /** The home before the first start: the mods under test, the welcome done, updates and sounds off, light look. */
  private async install(mods: Mod[], app: string): Promise<void> {
    const { stdout } = await exec(app, ["--version"], { env: this.env });
    const version = stdout.trim().split(/\s+/).pop()!;
    mkdirSync(join(this.home, "mods"), { recursive: true });
    // So `just dev-clean` stops only this working tree's leftovers (scripts/dev.ts).
    writeFileSync(join(this.root, ownerFile), required(this.env, "HERDR_VOICE_DEV_DIR", "set by scripts/dev.ts"));
    for (const m of mods) {
      cpSync(m.dir, join(this.home, "mods", m.name), { recursive: true, filter: (src) => !generated.has(src.split("/").pop()!) });
    }
    const json = (file: string, value: unknown) => writeFileSync(join(this.home, file), `${JSON.stringify(value, null, 2)}\n`);
    json("shared.json", { "frame.welcomed": "skipped" });
    json("settings.json", { appearance: "light", updates: "off", sounds: { enabled: false } });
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
    mkdirSync(run, { recursive: true, mode: 0o700 });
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
    await this.waitFor(() => existsSync(file), 10_000, "herdr-app to write keys.json");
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
    await this.waitFor(async () => (await this.status()).layout === layoutName, 10_000, "the journey layout to show");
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
      }, 30_000, `mod ${m.name} to show`);
    }
  }

  /** Runs the sandbox script; returns its exit status and output without failing. */
  private async run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    try {
      const { stdout, stderr } = await exec(sandboxScript, args, { env: this.env, maxBuffer: 16 * 1024 * 1024 });
      return { code: 0, stdout, stderr };
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string; message: string };
      return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr || err.message };
    }
  }

  /** Runs the sandbox script and returns what it printed; fails with its output when it fails. */
  async sandbox(args: string[]): Promise<string> {
    const r = await this.run(args);
    if (r.code === 0) return r.stdout;
    // `up` prints the window's log on stdout when the window dies, and the reason on stderr.
    const output = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`sandbox ${args.join(" ")} failed: ${output}`);
  }

  /**
   * Runs an app command (`herdr-app do`), such as `layout.switch` or a mod's `<mod>.<command>`. A mod's command is
   * unknown until the mod has loaded after the start, so that one is retried for a few seconds.
   */
  async do(command: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const deadline = Date.now() + 10_000;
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
    await this.waitFor(() => !this.notes().some(which), 10_000, "released notes to close");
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
   * Saves a screenshot of the window once it has settled: shots are taken until three in a row are identical, so
   * animations have finished, also when the machine is slow. Fails if the window never settles.
   */
  async shot(file: string, timeoutMs = 15_000): Promise<void> {
    mkdirSync(dirname(file), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const next = `${file}.next.png`;
    await this.sandbox(["shot", file]);
    for (let same = 0; same < 2; ) {
      await sleep(250);
      await this.sandbox(["shot", next]);
      // The same frame encodes to the same PNG bytes.
      same = readFileSync(file).equals(readFileSync(next)) ? same + 1 : 0;
      cpSync(next, file);
      if (same < 2 && Date.now() > deadline) throw new Error(`the window did not settle within ${timeoutMs} ms`);
    }
    await exec("rm", ["-f", next]);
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
      `--- app.log (last ${lines} lines)`,
      tail("app.log"),
      `--- weston.log (last ${lines} lines)`,
      tail("weston.log"),
      "--- end of diagnostics",
    ].join("\n");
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
   * Stops the window, its core and its display, and deletes the sandbox. Safe to call twice. The script's `down`
   * finds the window by its pid file; a window that died while starting leaves its core client behind, so every
   * process that still carries this sandbox's home (a unique path) is stopped too.
   */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    // `down` can fail to delete the folder while the closing window still writes to it; the folder goes below.
    const down = await this.sandbox(["down"]).then(() => null, (e: Error) => e);
    for (let i = 0; i < 50 && reap(this.home, this.name) > 0; i++) await sleep(100);
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (this.runtime) rmSync(this.runtime, { recursive: true, force: true });
    if (existsSync(this.root)) throw down ?? new Error(`could not delete ${this.root}`);
  }
}
