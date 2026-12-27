// A journey that dies part way leaves no process behind (#158): the fixture's teardown stops its sandbox when the
// path fails, and the sandbox's watchdog when the worker is killed (a timeout, Ctrl-C), where no teardown runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { leftoverSandboxes, prepare, xdgEnv } from "../dev.ts";
import { processesUsing, stopAll } from "../lib/leftovers.ts";
import { repoRoot } from "../lib/repo.ts";
import { waitMs } from "./lib/herdr.ts";
import { runPlaywright } from "./run.ts";
import teardown from "./teardown.ts";

const config = join(repoRoot, "scripts/journeys/fixtures/leak/playwright.config.ts");
const canRun =
  process.platform === "linux" &&
  Boolean(process.env.EARFUL_JOURNEY_VK_ICD) &&
  existsSync(join(repoRoot, "node_modules/@playwright/test")) &&
  spawnSync("sh", ["-c", "command -v herdr-app"]).status === 0;
// In CI they never skip: a missing tool fails them there.
const skip = !canRun && !process.env.CI && "needs Linux, node_modules and the dev shell";

for (const [mode, how] of [["fail", "fails"], ["kill", "is killed"]] as const) {
  test(`a journey path that ${how} part way leaves no process and no sandbox behind`, { skip }, async () => {
    const dev = mkdtempSync("/tmp/hvt-leak-");
    const env = xdgEnv(dev);
    try {
      prepare(env);
      const r = runPlaywright(config, [], { ...env, LEAK_FIXTURE: mode });
      assert.notEqual(r.status, 0, r.output);
      assert.match(r.output, mode === "fail" ? /the path fails part way/ : /worker process exited unexpectedly|Worker process exited/i);
      // Everything the path started carries the dev folder (HERDR_VOICE_DEV_DIR, the XDG folders).
      let gone = false;
      for (let waited = 0; waited < waitMs && !(gone = processesUsing(dev).length === 0); waited += 100) {
        // timing: a poll interval while the watchdog stops the sandbox, not a limit
        await new Promise((done) => setTimeout(done, 100));
      }
      const left = processesUsing(dev);
      await stopAll(() => processesUsing(dev), 0);
      assert.ok(gone, `the path left processes running:\n${left.map((p) => `${p.pid} ${p.command}`).join("\n")}\n${r.output}`);
      assert.deepEqual(leftoverSandboxes(dev), []);
    } finally {
      await stopAll(() => processesUsing(dev), 0);
      for (const name of leftoverSandboxes(dev)) rmSync(`/var/tmp/herdr-app-${name}`, { recursive: true, force: true });
      rmSync(dev, { recursive: true, force: true });
      rmSync(env.XDG_RUNTIME_DIR, { recursive: true, force: true });
    }
  });
}

test("the global teardown fails a run that left a sandbox process, names it and stops it", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const dev = mkdtempSync("/tmp/hvt-teardown-");
  const previous = process.env.HERDR_VOICE_DEV_DIR;
  // A sandbox's core as herdr-core starts it: its session and the dev folder's XDG folders, no HERDR_VOICE_DEV_DIR.
  const core = spawn("sleep", ["infinity"], { env: { PATH: process.env.PATH, HC_SESSION: "herdr-app-hvj-0000test", XDG_CONFIG_HOME: join(dev, "config") }, stdio: "ignore" });
  // Another working tree's sandbox, and a process of this tree that is no sandbox's: both left alone.
  const other = spawn("sleep", ["infinity"], { env: { PATH: process.env.PATH, HC_SESSION: "herdr-app-hvj-0000test", XDG_CONFIG_HOME: `${dev}-other/config` }, stdio: "ignore" });
  const runner = spawn("sleep", ["infinity"], { env: { PATH: process.env.PATH, HERDR_VOICE_DEV_DIR: dev }, stdio: "ignore" });
  try {
    await new Promise((r) => core.once("spawn", r));
    const exited = new Promise((r) => core.once("exit", r));
    process.env.HERDR_VOICE_DEV_DIR = dev;
    await assert.rejects(teardown(), new RegExp(`journeys left 1 sandbox process running \\(#158\\)[^]*${core.pid}: sleep infinity`));
    await exited;
    assert.equal(other.exitCode, null);
    assert.equal(runner.exitCode, null);
    await teardown();
  } finally {
    if (previous === undefined) delete process.env.HERDR_VOICE_DEV_DIR;
    else process.env.HERDR_VOICE_DEV_DIR = previous;
    for (const p of [core, other, runner]) p.kill("SIGKILL");
    rmSync(dev, { recursive: true, force: true });
  }
});
