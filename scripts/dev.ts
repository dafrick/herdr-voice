// Keeps what recipes start off the person's real folders (ADR 0019, design 2i).
//
//   node scripts/dev.ts env -- <command> [args...]   run a command with the XDG folders under $HERDR_VOICE_DEV_DIR
//   node scripts/dev.ts clean                         stop leftover journey sandboxes and remove those folders
//
// Recipes that start Earful or herdr-app run through `env`. XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME and
// XDG_CACHE_HOME go to .dev/ in the working tree. XDG_RUNTIME_DIR holds sockets, whose paths may be at most 107
// bytes, too short for .dev/ in a deep checkout, so it is a short private folder in /tmp instead (not $TMPDIR, which
// `nix develop` changes on every start), named after the working tree so `clean` finds it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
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
 * Sends SIGTERM to every process of this user that belongs to sandbox `name`: its environment has
 * HERDR_APP_HOME=`home` (the window and its core client) or HC_SESSION=herdr-app-`name` (its core). Returns how many.
 */
export function reap(home: string, name: string): number {
  const markers = [`HERDR_APP_HOME=${home}`, `HC_SESSION=herdr-app-${name}`];
  let n = 0;
  if (!existsSync("/proc")) return 0; // not Linux: no journeys, so no sandboxes
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    let env: string;
    try {
      env = readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch {
      continue; // another user's process, or gone
    }
    const vars = env.split("\0");
    if (!markers.some((m) => vars.includes(m))) continue;
    try {
      process.kill(Number(pid), "SIGTERM");
      n++;
    } catch {
      // exited meanwhile
    }
  }
  return n;
}

function clean(root: string): void {
  const dev = devDir(root);
  const env = { ...process.env, ...xdgEnv(dev) };
  const script = join(root, "scripts/journeys/sandbox/sandbox");
  for (const name of leftoverSandboxes(dev)) {
    const dir = join(sandboxBase, `herdr-app-${name}`);
    // The script's `down` kills the pid in xpid; a stale file could name a process that is no longer Weston.
    const xpid = join(dir, "xpid");
    if (existsSync(xpid) && !isSandboxDisplay(readFileSync(xpid, "utf8").trim(), name)) rmSync(xpid);
    spawnSync(script, ["down"], { env: { ...env, HERDR_APP_SANDBOX: name }, encoding: "utf8" });
    // As in the journey fixture: whatever `down` missed (scripts/journeys/lib/herdr.ts).
    for (let i = 0; i < 50 && reap(join(dir, "home"), name) > 0; i++) spawnSync("sleep", ["0.1"]);
    rmSync(dir, { recursive: true, force: true });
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

function main(argv: string[]): number {
  const root = repoRoot;
  if (argv[0] === "clean" && argv.length === 1) {
    clean(root);
    return 0;
  }
  if (argv[0] === "env" && argv[1] === "--" && argv.length > 2) {
    const env = xdgEnv(devDir(root));
    prepare(env);
    const r = spawnSync(argv[2], argv.slice(3), { stdio: "inherit", env: { ...cleanGitEnv(), ...env } });
    if (r.error) {
      console.error(`${argv[2]}: ${r.error.message}`);
      return 127;
    }
    return r.status ?? 1;
  }
  console.error("usage: node scripts/dev.ts env -- <command> [args...] | clean");
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
