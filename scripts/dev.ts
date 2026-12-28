// Keeps what recipes start off the person's real folders (ADR 0019, design 2i).
//
//   node scripts/dev.ts env -- <command> [args...]   run a command with the XDG folders under $HERDR_VOICE_DEV_DIR,
//                                                     guarded as below
//   node scripts/dev.ts guard -- <command> [args...] run a command with a TMPDIR of its own, then fail when any
//                                                     process whose environment names that folder is left (#158)
//                                                     or anything is left in the folder (#219)
//   node scripts/dev.ts clean                         stop leftover journey sandboxes and remove those folders
//   node scripts/dev.ts watch <sandbox> [runtime]     (the journey fixture's watchdog) wait for the end of stdin,
//                                                     then stop the sandbox if it is still there
//
// Recipes that start Earful or herdr-app run through `env`. XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME and
// XDG_CACHE_HOME go to .dev/ in the working tree. XDG_RUNTIME_DIR holds sockets, whose paths may be at most 107
// bytes, too short for .dev/ in a deep checkout, so it is a short private folder in /tmp instead (not $TMPDIR, which
// `nix develop` changes on every start), named after the working tree so `clean` finds it.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { constants, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { processesUsing, stopAll } from "./lib/leftovers.ts";
import { repoRoot } from "./lib/repo.ts";
import { cleanGitEnv } from "./lib/tools.ts";

/** Sandboxes started by the journey runner are named with this prefix (scripts/journeys/lib/herdr.ts). */
export const sandboxPrefix = "hvj-";
/** The herdr-app sandbox script keeps each sandbox here (scripts/journeys/sandbox/sandbox). */
export const sandboxBase = "/var/tmp";
/** File in a sandbox's folder naming the dev folder of the working tree that started it. */
export const ownerFile = "hv-owner";

/** The folder for runtime files: $HERDR_VOICE_DEV_DIR, else .dev/ in the working tree. */
export function devDir(root: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.HERDR_VOICE_DEV_DIR || join(root, ".dev"));
}

/** The short runtime folder that belongs to a dev folder. */
export function runtimeDir(dev: string, tmp = "/tmp"): string {
  return join(tmp, `hv-${createHash("sha256").update(dev).digest("hex").slice(0, 12)}`);
}

/** The XDG variables for a dev folder. */
export function xdgEnv(dev: string, tmp = "/tmp"): Record<string, string> {
  return {
    HERDR_VOICE_DEV_DIR: dev,
    XDG_CONFIG_HOME: join(dev, "config"),
    XDG_DATA_HOME: join(dev, "share"),
    XDG_STATE_HOME: join(dev, "state"),
    XDG_CACHE_HOME: join(dev, "cache"),
    XDG_RUNTIME_DIR: runtimeDir(dev, tmp),
  };
}

/**
 * Creates the folders. The runtime folder is in a shared temporary folder, so it must be ours, private and not a
 * link; otherwise someone else could read the sockets in it.
 */
export function prepare(env: Record<string, string>): void {
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) mkdirSync(env[k], { recursive: true });
  const run = env.XDG_RUNTIME_DIR;
  if (!existsSync(run)) mkdirSync(run, { mode: 0o700 });
  const st = lstatSync(run);
  const uid = userInfo().uid;
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o077) !== 0) {
    throw new Error(`${run} is not a private folder of this user; remove it and run again`);
  }
}

/**
 * Leftover journey sandboxes of this working tree: /var/tmp/herdr-app-hvj-* folders owned by this user whose owner
 * file names `dev`. Sandboxes of other working trees on the same machine, which may be running, are left alone.
 */
export function leftoverSandboxes(dev: string, base = sandboxBase): string[] {
  if (!existsSync(base)) return [];
  const uid = userInfo().uid;
  return readdirSync(base)
    .filter((n) => n.startsWith(`herdr-app-${sandboxPrefix}`))
    .filter((n) => {
      try {
        return statSync(join(base, n)).uid === uid && readFileSync(join(base, n, ownerFile), "utf8") === dev;
      } catch {
        return false;
      }
    })
    .map((n) => n.slice("herdr-app-".length))
    .sort();
}

/** True when `pid` is the Weston of sandbox `name`, so stopping it cannot hit an unrelated process. */
export function isSandboxDisplay(pid: string, name: string): boolean {
  if (!/^\d+$/.test(pid)) return false;
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(`--socket=herdr-app-${name}`);
  } catch {
    return false;
  }
}

/**
 * Sends `signal` (SIGTERM unless given) to every process of this user but this one that belongs to sandbox `name`:
 * its environment has HERDR_APP_HOME=`home` (the window and its core client) or HC_SESSION=herdr-app-`name` (its
 * core, its terminals and Earful). Returns how many.
 */
export function reap(home: string, name: string, signal: NodeJS.Signals = "SIGTERM"): number {
  const markers = [`HERDR_APP_HOME=${home}`, `HC_SESSION=herdr-app-${name}`];
  let n = 0;
  if (!existsSync("/proc")) return 0; // not Linux: no journeys, so no sandboxes
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
    let env: string;
    try {
      env = readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch {
      continue; // another user's process, or gone
    }
    const vars = env.split("\0");
    if (!markers.some((m) => vars.includes(m))) continue;
    try {
      process.kill(Number(pid), signal);
      n++;
    } catch {
      // exited meanwhile
    }
  }
  return n;
}

/**
 * Stops the processes of sandbox `name`, found as `reap` finds them: SIGTERM for `graceMs`, then SIGKILL, until none
 * is left or `ceilingMs` passes. Returns how many were still there at the end.
 */
export async function reapAll(home: string, name: string, graceMs = 3000, ceilingMs = 10000): Promise<number> {
  for (let waited = 0; ; waited += 100) {
    const n = reap(home, name, waited < graceMs ? "SIGTERM" : "SIGKILL");
    if (n === 0 || waited >= ceilingMs) return n;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Stops sandbox `name` and removes its folders, as the journey fixture's `stop` does: the script's `down` with `env`
 * (the sandbox's own, so `hc server stop` reaches its core), then whatever it missed, then the sandbox folder and its
 * own runtime folder (`isolate`): `runtime`, by default `name` in env.XDG_RUNTIME_DIR. Returns how many of its
 * processes would not stop.
 */
export async function stopSandbox(root: string, name: string, env: NodeJS.ProcessEnv, runtime = env.XDG_RUNTIME_DIR && join(env.XDG_RUNTIME_DIR, name)): Promise<number> {
  const dir = join(sandboxBase, `herdr-app-${name}`);
  // The script's `down` kills the pid in xpid; a stale file could name a process that is no longer Weston.
  const xpid = join(dir, "xpid");
  if (existsSync(xpid) && !isSandboxDisplay(readFileSync(xpid, "utf8").trim(), name)) rmSync(xpid);
  spawnSync(join(root, "scripts/journeys/sandbox/sandbox"), ["down"], { env: { ...env, HERDR_APP_SANDBOX: name }, encoding: "utf8", timeout: 60_000 });
  const left = await reapAll(join(dir, "home"), name);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (runtime) rmSync(runtime, { recursive: true, force: true });
  return left;
}

/**
 * The journey fixture's watchdog for sandbox `name` (#158): it runs in a session of its own, so Ctrl-C does not
 * reach it, and waits for the end of its stdin, a pipe only the fixture's process holds. That ends when the fixture
 * stops the sandbox or its process dies in any way (a killed worker, a timeout, Ctrl-C); a sandbox still there
 * then is stopped, with the sandbox's environment, which it was started with, and `runtime`, its own runtime folder
 * when it has one.
 */
async function watch(root: string, name: string, runtime?: string): Promise<void> {
  await new Promise<void>((done) => {
    process.stdin.on("end", done).on("close", done).on("error", () => done());
    process.stdin.resume();
  });
  if (existsSync(join(sandboxBase, `herdr-app-${name}`))) await stopSandbox(root, name, process.env, runtime ?? "");
}

/** This script, as the journey fixture starts it for `watch` (scripts/journeys/lib/herdr.ts). */
const watchScript = import.meta.filename;

/**
 * Runs `command` with a TMPDIR of its own, then fails (exit 1, or the command's own failure) when any process whose
 * environment names that folder is left, and stops those (#158), or when anything is left in the folder (#219).
 * Everything the command starts inherits TMPDIR (Rust's test folders are in it, and herdr-core keeps it), and an
 * environment is fixed when a program starts, so this finds only what this run left; a command line that names the
 * folder (someone's `ls /tmp/*`) never counts.
 * Sandbox watchdogs (`watch`) of the run that are still stopping their sandbox, as after Ctrl-C, get to finish
 * first. Ctrl-C reaches the command from the terminal; SIGTERM and SIGHUP are passed on to it.
 */
export async function guard(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const run = mkdtempSync("/tmp/hvr-");
  try {
    const child = spawn(command, args, { stdio: "inherit", env: { ...env, TMPDIR: run } });
    const pass = (signal: NodeJS.Signals) => () => child.kill(signal);
    const handlers = { SIGINT: () => {}, SIGTERM: pass("SIGTERM"), SIGHUP: pass("SIGHUP") } as const;
    for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
    const status = await new Promise<number>((done) => {
      child.on("error", (e) => {
        console.error(`${command}: ${e.message}`);
        done(127);
      });
      child.on("exit", (code, signal) => done(code ?? 128 + (signal ? constants.signals[signal] : 0)));
    });
    for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);
    const watchdogs = () => processesUsing(run).filter((p) => p.command.includes(` ${watchScript} watch `));
    // Up to longer than a watchdog's stop can take (`down` gets 60 s, reapAll 10 s), so a slow one is not cut short.
    for (let waited = 0; waited < 120_000 && watchdogs().length > 0; waited += 100) await new Promise((r) => setTimeout(r, 100));
    let failed = false;
    const left = processesUsing(run);
    if (left.length > 0) {
      for (const p of left) console.error(`leftover process ${p.pid}: ${p.command}`);
      console.error(`${command} left ${left.length} process${left.length === 1 ? "" : "es"} running when it ended; stopping them (#158)`);
      const stuck = await stopAll(() => processesUsing(run));
      for (const p of stuck) console.error(`leftover process ${p.pid} would not stop: ${p.command}`);
      failed = true;
    }
    // Every test removes what it writes to TMPDIR, also when it fails (#219); the folder is removed below either way.
    const files = readdirSync(run, { withFileTypes: true }).map((e) => `${e.name}${e.isDirectory() ? "/" : ""}`).sort();
    if (files.length > 0) {
      for (const f of files) console.error(`leftover in TMPDIR: ${f}`);
      console.error(`${command} left ${files.length} file${files.length === 1 ? "" : "s"} or folder${files.length === 1 ? "" : "s"} in its TMPDIR when it ended; removing ${files.length === 1 ? "it" : "them"} (#219)`);
      failed = true;
    }
    return failed ? status || 1 : status;
  } finally {
    rmSync(run, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function clean(root: string): Promise<void> {
  const dev = devDir(root);
  const env = { ...process.env, ...xdgEnv(dev) };
  for (const name of leftoverSandboxes(dev)) {
    await stopSandbox(root, name, env);
    console.log(`stopped leftover sandbox ${name}`);
  }
  // Named, not printed: the paths come from the environment (HERDR_VOICE_DEV_DIR).
  for (const [dir, what] of [[dev, "the dev folder (.dev/)"], [env.XDG_RUNTIME_DIR!, "its runtime folder in /tmp"]]) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      console.log(`removed ${what}`);
    }
  }
}

async function main(argv: string[]): Promise<number> {
  const root = repoRoot;
  if (argv[0] === "clean" && argv.length === 1) {
    await clean(root);
    return 0;
  }
  if (argv[0] === "watch" && (argv.length === 2 || argv.length === 3)) {
    await watch(root, argv[1], argv[2]);
    return 0;
  }
  if (argv[0] === "env" && argv[1] === "--" && argv.length > 2) {
    const env = xdgEnv(devDir(root));
    prepare(env);
    return guard(argv[2], argv.slice(3), { ...cleanGitEnv(), ...env });
  }
  if (argv[0] === "guard" && argv[1] === "--" && argv.length > 2) return guard(argv[2], argv.slice(3), process.env);
  console.error("usage: node scripts/dev.ts env -- <command> [args...] | guard -- <command> [args...] | clean | watch <sandbox> [runtime]");
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
