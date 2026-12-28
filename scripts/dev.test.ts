import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";
import { devDir, isSandboxDisplay, leftoverSandboxes, ownerFile, prepare, reap, reapAll, runtimeDir, xdgEnv } from "./dev.ts";
import { inEnvironment, processesWhere, stopAll } from "./lib/leftovers.ts";

test("the XDG folders go under the dev folder, the runtime folder to a short private one", () => {
  const env = xdgEnv("/work/tree/.dev", "/tmp");
  assert.equal(env.XDG_CONFIG_HOME, "/work/tree/.dev/config");
  assert.equal(env.XDG_DATA_HOME, "/work/tree/.dev/share");
  assert.equal(env.XDG_STATE_HOME, "/work/tree/.dev/state");
  assert.equal(env.XDG_CACHE_HOME, "/work/tree/.dev/cache");
  assert.match(env.XDG_RUNTIME_DIR, /^\/tmp\/hv-[0-9a-f]{12}$/);
  // Each working tree gets its own runtime folder, and always the same one.
  assert.equal(runtimeDir("/work/tree/.dev", "/tmp"), env.XDG_RUNTIME_DIR);
  assert.notEqual(runtimeDir("/work/other/.dev", "/tmp"), env.XDG_RUNTIME_DIR);
});

test("HERDR_VOICE_DEV_DIR moves the dev folder", () => {
  assert.equal(devDir("/repo", {}), "/repo/.dev");
  assert.equal(devDir("/repo", { HERDR_VOICE_DEV_DIR: "/elsewhere" }), "/elsewhere");
});

test("prepare creates the folders and refuses a runtime folder that is not private", () => {
  const base = makeTree({});
  const env = xdgEnv(join(base, ".dev"), base);
  prepare(env);
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"]) assert.ok(existsSync(env[k]), k);
  chmodSync(env.XDG_RUNTIME_DIR, 0o755);
  assert.throws(() => prepare(env), /not a private folder/);

  const linked = xdgEnv(join(base, "other"), base);
  mkdirSync(join(base, "target"), { mode: 0o700 });
  symlinkSync(join(base, "target"), linked.XDG_RUNTIME_DIR);
  assert.throws(() => prepare(linked), /not a private folder/);
});

test("env runs the command with the XDG folders under the dev folder", () => {
  const dev = makeTree({});
  const out = join(dev, "out.txt");
  const r = spawnSync("node", ["scripts/dev.ts", "env", "--", "sh", "-c", `echo "$XDG_CACHE_HOME $XDG_RUNTIME_DIR" > ${out}`], {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, HERDR_VOICE_DEV_DIR: dev },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const [cache, run] = readFileSync(out, "utf8").trim().split(" ");
  assert.equal(cache, join(dev, "cache"));
  assert.equal(run, runtimeDir(dev));
  rmSync(run, { recursive: true, force: true });
});

test("leftover sandboxes are the journey runner's folders of this working tree", () => {
  const base = makeTree({});
  const mine = "/work/tree/.dev";
  for (const n of ["herdr-app-hvj-0a1b2c3d", "herdr-app-sandbox", "herdr-app-hvj-ffffffff", "herdr-app-hvj-11111111", "herdr-app-hvj-22222222", "unrelated"]) {
    mkdirSync(join(base, n));
  }
  writeFileSync(join(base, "herdr-app-hvj-0a1b2c3d", ownerFile), mine);
  writeFileSync(join(base, "herdr-app-hvj-ffffffff", ownerFile), mine);
  writeFileSync(join(base, "herdr-app-hvj-11111111", ownerFile), "/other/tree/.dev");
  // hvj-22222222 has no owner file: not known to be ours, so left alone.
  assert.deepEqual(leftoverSandboxes(mine, base), ["hvj-0a1b2c3d", "hvj-ffffffff"]);
  assert.deepEqual(leftoverSandboxes(mine, join(base, "missing")), []);
});

test("a pid counts as a sandbox display only when it is that sandbox's Weston", () => {
  assert.equal(isSandboxDisplay(String(process.pid), "hvj-00000000"), false);
  assert.equal(isSandboxDisplay("not-a-pid", "hvj-00000000"), false);
  assert.equal(isSandboxDisplay("999999999", "hvj-00000000"), false);
});

test("reap stops the processes of one sandbox, found by its home or its core session, and nothing else", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const name = `hvj-test${process.pid}`;
  const start = (env: Record<string, string>) => spawn("sleep", ["infinity"], { env: { ...process.env, ...env }, stdio: "ignore" });
  const window = start({ HERDR_APP_HOME: `/var/tmp/herdr-app-${name}/home` });
  const core = start({ HC_SESSION: `herdr-app-${name}` });
  const other = start({ HC_SESSION: "herdr-app-hvj-someone-else" });
  const exited = (p: ReturnType<typeof spawn>) => new Promise((r) => p.once("exit", r));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(reap(`/var/tmp/herdr-app-${name}/home`, name), 2);
  await Promise.all([exited(window), exited(core)]);
  assert.equal(other.exitCode, null);
  other.kill();
});

test("reapAll kills what ignores SIGTERM once the grace has passed", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const name = `hvj-test${process.pid}-stubborn`;
  // An interactive shell in a terminal ignores SIGTERM too.
  const stubborn = spawn("sh", ["-c", "trap '' TERM; echo ready; exec sleep infinity"], { env: { ...process.env, HC_SESSION: `herdr-app-${name}` }, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => stubborn.stdout!.once("data", r));
  const exited = new Promise((r) => stubborn.once("exit", (_, signal) => r(signal)));
  assert.equal(await reapAll(`/var/tmp/herdr-app-${name}/home`, name, 200), 0);
  assert.equal(await exited, "SIGKILL");
});

const dev = join(import.meta.dirname, "dev.ts");
const tagged = (tag: string) => processesWhere((environ) => environ.split("\0").includes(`HVT_GUARD_TAG=${tag}`));

/** Runs `guard -- sh -c script` with a tag in the environment the run's processes inherit. */
function guarded(script: string, tag: string) {
  return spawnSync("node", [dev, "guard", "--", "sh", "-c", script], { encoding: "utf8", env: { ...process.env, HVT_GUARD_TAG: tag } });
}

test("an environment names a folder by a variable whose value is the folder, a path in it or a list that has one", () => {
  const env = (...vars: string[]) => `${vars.join("\0")}\0`;
  assert.ok(inEnvironment(env("TMPDIR=/tmp/hvr-ab"), "/tmp/hvr-ab"));
  assert.ok(inEnvironment(env("A=1", "XDG_RUNTIME_DIR=/tmp/hvr-ab/snk-hc-1-0/run"), "/tmp/hvr-ab"));
  assert.ok(inEnvironment(env("PATH=/bin:/tmp/hvr-ab/bin"), "/tmp/hvr-ab"));
  assert.equal(inEnvironment(env("TMPDIR=/tmp/hvr-abc"), "/tmp/hvr-ab"), false);
  // Only a whole value counts, never text inside one.
  assert.equal(inEnvironment(env("NOTE=see /tmp/hvr-ab"), "/tmp/hvr-ab"), false);
  assert.equal(inEnvironment(env("OLDPWD=/home/x", "_=/usr/bin/ls"), "/tmp/hvr-ab"), false);
});

test("a process the run did not start survives the guard even when its command line names the run's folder", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const tag = `bystander-${process.pid}`;
  // The run prints its folder, waits until the bystander runs, then ends, leaving nothing of its own.
  const g = spawn("node", [dev, "guard", "--", "sh", "-c", 'echo "$TMPDIR"; read -r _'], { env: { ...process.env, HVT_GUARD_TAG: `${tag}-run` }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  g.stderr!.on("data", (d) => (stderr += String(d)));
  const folder = (await new Promise<string>((r) => g.stdout!.once("data", (d) => r(String(d))))).trim();
  // Another person's `tail -f`, `ls /tmp/*` or `rm -rf /tmp/hvr-*`: the folder in its arguments, not its environment.
  // `; :` keeps the shell, whose arguments name the folder, from handing its pid to `sleep`.
  const bystander = spawn("sh", ["-c", "echo ready; sleep infinity; :", `${folder}/file`], { env: { PATH: process.env.PATH, HVT_GUARD_TAG: tag }, stdio: ["ignore", "pipe", "ignore"], detached: true });
  try {
    await new Promise((r) => bystander.stdout!.once("data", r));
    const status = new Promise<number | null>((r) => g.once("exit", (code) => r(code)));
    g.stdin!.end("go\n");
    assert.equal(await status, 0, stderr);
    assert.equal(stderr, "");
    assert.ok(tagged(tag).some((p) => p.pid === bystander.pid), "the bystander was stopped");
  } finally {
    process.kill(-bystander.pid!, "SIGKILL");
  }
});

test("guard passes the command's status through when it leaves nothing running", { skip: process.platform !== "linux" && "Linux only" }, () => {
  const r = guarded('test -d "$TMPDIR" && exit 3', `clean-${process.pid}`);
  assert.equal(r.status, 3, r.stderr);
  assert.equal(r.stderr, "");
});

test("guard fails a run that leaves a process behind, names it and stops it, and leaves other processes alone", { skip: process.platform !== "linux" && "Linux only" }, () => {
  const tag = `left-${process.pid}`;
  // A process of this user that the run did not start, as the person's own herdr-core is: never touched.
  const theirs = spawn("sleep", ["infinity"], { env: { ...process.env, HVT_GUARD_TAG: tag }, stdio: "ignore" });
  try {
    // A daemon in a session of its own, as `hc server start` leaves herdr-core.
    const r = guarded("setsid sleep infinity </dev/null >/dev/null 2>&1 &", tag);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /leftover process \d+: sleep infinity/);
    assert.match(r.stderr, /left 1 process running when it ended/);
    assert.deepEqual(tagged(tag).map((p) => p.pid), [theirs.pid]);
  } finally {
    theirs.kill();
  }
});

test("guard keeps a failing command's status when it also leaves a process behind", { skip: process.platform !== "linux" && "Linux only" }, () => {
  const tag = `failed-${process.pid}`;
  const r = guarded("setsid sleep infinity </dev/null >/dev/null 2>&1 & exit 4", tag);
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /leftover process/);
  assert.deepEqual(tagged(tag), []);
});

test("guard stopped by SIGTERM (CI cancelling a job) stops the command and what it left", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const tag = `term-${process.pid}`;
  const g = spawn("node", [dev, "guard", "--", "sh", "-c", "setsid sleep infinity </dev/null >/dev/null 2>&1 & echo ready; exec sleep infinity"], { env: { ...process.env, HVT_GUARD_TAG: tag }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  g.stderr!.on("data", (d) => (stderr += String(d)));
  await new Promise((r) => g.stdout!.once("data", r));
  const status = new Promise<number | null>((r) => g.once("exit", (code) => r(code)));
  g.kill("SIGTERM");
  assert.equal(await status, 128 + 15, stderr);
  assert.match(stderr, /leftover process \d+: sleep infinity/);
  assert.deepEqual(tagged(tag), []);
});

test("guard fails a run that leaves files or folders in its TMPDIR, names them and removes the folder (#219)", { skip: process.platform !== "linux" && "Linux only" }, () => {
  // A test that writes into the temporary folder and never removes what it wrote.
  const r = guarded('echo "$TMPDIR"; mkdir "$TMPDIR/earful-release-cpu-1" && : > "$TMPDIR/earful-release-cpu-1/earful" && : > "$TMPDIR/checked-gguf-1"', `files-${process.pid}`);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^leftover in TMPDIR: checked-gguf-1$/m);
  assert.match(r.stderr, /^leftover in TMPDIR: earful-release-cpu-1\/$/m);
  assert.match(r.stderr, /left 2 files or folders in its TMPDIR when it ended; removing them \(#219\)/);
  assert.equal(existsSync(r.stdout.trim()), false);
});

test("guard keeps a failing command's status when it also leaves a file in its TMPDIR", { skip: process.platform !== "linux" && "Linux only" }, () => {
  const r = guarded(': > "$TMPDIR/left"; exit 5', `files-failed-${process.pid}`);
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /^leftover in TMPDIR: left$/m);
});

test("stopAll leaves a pid alone once its start time differs from when it was found: a reused pid is another process", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const other = spawn("sleep", ["infinity"], { stdio: "ignore" });
  try {
    await new Promise((r) => other.once("spawn", r));
    let rounds = 0;
    const left = await stopAll(() => (rounds++ < 2 ? [{ pid: other.pid!, command: "sleep infinity", start: "1" }] : []), 0);
    assert.deepEqual(left, []);
    assert.equal(other.exitCode, null);
    assert.equal(other.signalCode, null);
  } finally {
    other.kill("SIGKILL");
  }
});

test("guard lets the run's sandbox watchdogs finish stopping their sandbox before it looks for leftovers", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  // The run prints its folder and its pid, then ends when told. A watchdog of the run (its TMPDIR) outlives it, as
  // after Ctrl-C, until this test closes the watchdog's pipe; only then may the guard look for leftovers.
  const g = spawn("node", [dev, "guard", "--", "sh", "-c", 'echo "$TMPDIR $$"; read -r _'], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  g.stderr!.on("data", (d) => (stderr += String(d)));
  const [folder, pid] = (await new Promise<string>((r) => g.stdout!.once("data", (d) => r(String(d))))).trim().split(" ");
  const watchdog = spawn("node", [dev, "watch", `hvj-test${process.pid}-nosuch`], { env: { ...process.env, TMPDIR: folder }, stdio: ["pipe", "ignore", "ignore"], detached: true });
  const status = new Promise<number | null>((r) => g.once("exit", (code) => r(code)));
  try {
    // The watchdog runs `dev.ts watch` before the run ends, as a fixture's always does.
    await until(() => processesWhere((_, cmdline) => cmdline.includes(`${dev}\0watch\0`)).some((p) => p.pid === watchdog.pid));
    g.stdin!.end("go\n");
    await until(() => !existsSync(`/proc/${pid}`));
    // The run has ended and the watchdog still runs: the guard must be waiting, not done.
    assert.equal(g.exitCode, null, stderr);
    watchdog.stdin!.end();
    assert.equal(await status, 0, stderr);
    assert.equal(stderr, "");
  } finally {
    watchdog.kill("SIGKILL");
  }
});

/** Waits until `done` holds, polling, and fails after about a minute, the hang ceiling, if it never does. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; !done(); i++) {
    if (i === 6000) throw new Error("timed out waiting for a state");
    // timing: a poll interval while waiting for a state, not a limit
    await new Promise((r) => setTimeout(r, 10));
  }
}
