import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";
import { devDir, isSandboxDisplay, leftoverSandboxes, ownerFile, prepare, reap, runtimeDir, xdgEnv } from "./dev.ts";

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
  const start = (env: Record<string, string>) => spawn("sleep", ["30"], { env: { ...process.env, ...env }, stdio: "ignore" });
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
