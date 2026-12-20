import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FrameMemory, Herdr, runBounded, settle } from "./herdr.ts";

const canRun = process.platform === "linux" && Boolean(process.env.EARFUL_JOURNEY_VK_ICD) && spawnSync("sh", ["-c", "command -v herdr-app"]).status === 0;
const startEnv = { ...process.env, XDG_RUNTIME_DIR: "/tmp", HERDR_VOICE_DEV_DIR: "/nonexistent/.dev" };
const testName = () => `hvj-test-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;

test("a mod that cannot be installed leaves no sandbox folder behind", { skip: !canRun && "needs Linux and the dev shell" }, async () => {
  const name = testName();
  await assert.rejects(Herdr.start([{ name: "missing", dir: "/nonexistent/mod" }], startEnv, { name }), /ENOENT/);
  assert.equal(existsSync(`/var/tmp/herdr-app-${name}`), false);
});

test("a sandbox folder that exists already belongs to another run: start refuses it and leaves it alone", { skip: process.platform !== "linux" && "needs Linux" }, async () => {
  const name = testName();
  const root = `/var/tmp/herdr-app-${name}`;
  mkdirSync(root);
  writeFileSync(join(root, "theirs"), "another run's file");
  const bin = fakeHerdr();
  try {
    // No dev shell needed: the claim comes before anything is started.
    const env = { ...startEnv, EARFUL_JOURNEY_VK_ICD: "/nonexistent/icd.json", PATH: `${bin}:${process.env.PATH}` };
    await assert.rejects(Herdr.start([], env, { name }), /exists already/);
    assert.equal(readFileSync(join(root, "theirs"), "utf8"), "another run's file");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

/** A folder with stand-ins for herdr-app and herdr-core, so `start` gets as far as claiming its folder. */
function fakeHerdr(): string {
  const dir = mkdtempSync("/tmp/hvt-bin-");
  for (const cmd of ["herdr-app", "herdr-core"]) {
    writeFileSync(join(dir, cmd), "#!/bin/sh\necho 'herdr-app 0.0.0'\n", { mode: 0o755 });
  }
  return dir;
}

test("a sandbox command that hangs fails within its timeout, naming the command", { skip: process.platform !== "linux" && "needs Linux" }, async () => {
  const t0 = Date.now();
  const r = await runBounded("sleep", ["30"], process.env, 300);
  assert.ok(Date.now() - t0 < 5_000, `took ${Date.now() - t0} ms`);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /sleep 30 did not finish within 300 ms/);
});

/** `settle` with frames from a list (by capture) and a clock that each capture advances by `captureMs`. */
async function settleOver(frames: string[], captureMs: number, options = {}) {
  const dir = mkdtempSync("/tmp/hvt-settle-");
  let t = 0;
  let n = 0;
  const deps = { now: () => t, sleep: async (ms: number) => void (t += ms), explain: (a: string, b: string) => `${readFileSync(a, "utf8")} -> ${readFileSync(b, "utf8")}` };
  const capture = async (file: string) => {
    t += captureMs;
    writeFileSync(file, frames[Math.min(n++, frames.length - 1)]);
  };
  const file = join(dir, "01-step.png");
  try {
    const error = await settle(capture, file, options, deps).then(() => null, (e: Error) => e.message);
    return { error, captures: n, last: readFileSync(file, "utf8"), left: readdirSync(dir).sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a screenshot waits until the frame stopped changing, also when each capture is slow", async () => {
  const r = await settleOver(["a", "b", "c", "c", "c"], 2_000);
  assert.deepEqual(r, { error: null, captures: 5, last: "c", left: ["01-step.png"] });
  // Fast captures: three identical ones are not enough until they span quietMs.
  assert.equal((await settleOver(["a", "a"], 10, { intervalMs: 100, quietMs: 750 })).captures, 8);
});

test("a screenshot after no input takes one capture when it matches the last settled frame byte for byte", async () => {
  // The same frame as the last settled one: nothing moved since, so one capture is the screenshot.
  assert.deepEqual(await settleOver(["c", "c"], 300, { previous: Buffer.from("c") }), { error: null, captures: 1, last: "c", left: ["01-step.png"] });
  // Any difference from it (the app changed on its own: a timer, an Earful event, a popup that closes) is the full
  // settle, which waits until the change has finished.
  assert.deepEqual(await settleOver(["b", "c", "c", "c"], 300, { previous: Buffer.from("a") }), { error: null, captures: 4, last: "c", left: ["01-step.png"] });
  // One byte off is a difference too: there is no tolerance.
  assert.equal((await settleOver(["c", "c", "c"], 300, { previous: Buffer.from("c ") })).captures, 3);
});

test("a window that never stops changing fails at the ceiling, naming how often it changed, with its last frame", async () => {
  const frames = Array.from({ length: 200 }, (_, i) => `frame ${i % 2}`);
  const r = await settleOver(frames, 500, { timeoutMs: 20_000 });
  assert.match(r.error ?? "", /did not settle within 20000 ms: the frame changed \d+ times, last \d+ ms after the first capture; the last change: frame [01] -> frame [01]$/);
  assert.match(r.last, /^frame [01]$/);
  assert.deepEqual(r.left, ["01-step.png"]);
});

test("a capture that hangs fails at the ceiling, naming it, with the last frame kept", async () => {
  const dir = mkdtempSync("/tmp/hvt-settle-");
  const file = join(dir, "01-step.png");
  let n = 0;
  const capture = (out: string) => {
    if (n++ === 0) {
      writeFileSync(out, "first");
      return Promise.resolve();
    }
    return new Promise<void>(() => {}); // never ends, as a hung `import`
  };
  try {
    const t0 = Date.now();
    await assert.rejects(settle(capture, file, { timeoutMs: 300, intervalMs: 10 }), /the screenshot did not finish within the 300 ms ceiling/);
    assert.ok(Date.now() - t0 < 5_000);
    assert.deepEqual(readdirSync(dir), ["01-step.png"]);
    assert.equal(readFileSync(file, "utf8"), "first");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the last settled frame counts only while nothing was sent to the window since", () => {
  const m = new FrameMemory();
  assert.equal(m.previous(), undefined, "no screenshot yet");
  m.settled(Buffer.from("a"));
  assert.deepEqual(m.previous(), Buffer.from("a"));
  // Reading the window changes nothing in it.
  for (const read of [["status"], ["shot", "/tmp/x.png"], ["hc", "read", "t1"]]) m.sent(read);
  assert.deepEqual(m.previous(), Buffer.from("a"));
  // Input, a command, or any other hc call may: the next screenshot settles in full.
  for (const input of [["key", "Return"], ["click", "1", "2", "1"], ["type", "hi"], ["do", "journey-sample.greet"], ["hc", "send", "t1"]]) {
    m.settled(Buffer.from("a"));
    m.sent(input);
    assert.equal(m.previous(), undefined, input.join(" "));
  }
  m.settled(Buffer.from("b"));
  m.forget();
  assert.equal(m.previous(), undefined, "a failed screenshot leaves no frame to compare with");
});
