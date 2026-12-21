import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Herdr, runBounded, settle, settleTally, waitMs } from "./herdr.ts";

/** `p`, or a failure once `waitMs` passes: for a call that must end, whatever it waits on. */
function within<T>(what: string, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const hung = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not end`)), waitMs);
  });
  return Promise.race([p, hung]).finally(() => clearTimeout(timer));
}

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
  // timing: the bound under test; the command blocks forever, so the bound is its only way to end
  const r = await within("the bounded run", runBounded("sleep", ["infinity"], process.env, 300));
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /sleep infinity did not finish within 300 ms/);
});

/**
 * `settle` with raw frames from a list (by grab), a clock that each grab advances by `captureMs`, and an encoder that
 * writes `png:<raw>` (or what `encodeAs` makes of the raw frame); `encodes` counts its calls.
 */
async function settleOver(frames: (string | Buffer)[], captureMs: number, options = {}, encodeAs = (raw: Buffer) => `png:${raw.toString("utf8")}`) {
  const dir = mkdtempSync("/tmp/hvt-settle-");
  let t = 0;
  let n = 0;
  let encodes = 0;
  const deps = { now: () => t, sleep: async (ms: number) => void (t += ms), explain: (a: string, b: string) => `${readFileSync(a, "utf8")} -> ${readFileSync(b, "utf8")}` };
  const source = {
    grab: async (out: string) => {
      t += captureMs;
      writeFileSync(out, frames[Math.min(n++, frames.length - 1)]);
    },
    encode: async (raw: string, png: string) => {
      encodes++;
      writeFileSync(png, encodeAs(readFileSync(raw)));
    },
  };
  const file = join(dir, "01-step.png");
  try {
    const error = await settle(source, file, options, deps).then(() => null, (e: Error) => e.message);
    return { error, captures: n, encodes, last: readFileSync(file, "utf8"), left: readdirSync(dir).sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the opt-in step timing tallies each settle's captures and pauses, for JOURNEY_STEP_TIMING", async () => {
  settleTally.reset();
  const r = await settleOver(["a", "b", "c", "c", "c"], 2_000);
  assert.equal(settleTally.captures, r.captures);
  assert.equal(settleTally.pauses, r.captures - 1);
});

test("a screenshot waits until the frame stopped changing, also when each capture is slow", async () => {
  const r = await settleOver(["a", "b", "c", "c", "c"], 2_000);
  assert.deepEqual(r, { error: null, captures: 5, encodes: 1, last: "png:c", left: ["01-step.png"] });
  // Fast captures: three identical ones are not enough until they span quietMs.
  assert.equal((await settleOver(["a", "a"], 10, { intervalMs: 100, quietMs: 750 })).captures, 8);
});

/** A raw frame as `sandbox grab` writes it (BMP3, 24 bits, no compression): `w` x `h` grey pixels, one of them changed when `pixel` is given. */
function bmp(w: number, h: number, pixel?: number): Buffer {
  const row = Math.ceil((w * 3) / 4) * 4;
  const header = Buffer.alloc(54);
  header.write("BM", 0);
  header.writeUInt32LE(54 + row * h, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(w, 18);
  header.writeInt32LE(h, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  header.writeUInt32LE(row * h, 34);
  const body = Buffer.alloc(row * h, 0x80);
  if (pixel !== undefined) body[Math.floor(pixel / w) * row + (pixel % w) * 3] = 0x81;
  return Buffer.concat([header, body]);
}

test("the settle compares raw frames at full size and exactly: one pixel off keeps it going", async () => {
  // The encoder here loses all detail, as a resize can lose a pixel: only the raw frames show the change.
  const blur = () => "png:the same picture";
  const still = await settleOver([bmp(64, 48)], 300, {}, blur);
  const onePixel = await settleOver([bmp(64, 48), bmp(64, 48, 1000), bmp(64, 48, 1000)], 300, {}, blur);
  assert.equal(still.captures, 3);
  assert.equal(onePixel.captures, still.captures + 1, "the changed pixel restarted the quiet period");
  // Only the settled frame is encoded, once.
  assert.deepEqual([still.encodes, onePixel.encodes], [1, 1]);
});

test("a window that never stops changing fails at the ceiling, naming how often it changed, with its last frame", async () => {
  const frames = Array.from({ length: 200 }, (_, i) => `frame ${i % 2}`);
  const r = await settleOver(frames, 500, { timeoutMs: 20_000 });
  assert.match(r.error ?? "", /did not settle within 20000 ms: the frame changed \d+ times, last \d+ ms after the first capture; the last change: png:frame [01] -> png:frame [01]$/);
  assert.match(r.last, /^png:frame [01]$/);
  assert.deepEqual(r.left, ["01-step.png"]);
});

test("a capture that hangs fails at the ceiling, naming it, with the last frame kept", async () => {
  const dir = mkdtempSync("/tmp/hvt-settle-");
  const file = join(dir, "01-step.png");
  let n = 0;
  // The frame source; named as the capture it replaced, which timing-allow.json records this test's limit by.
  const capture = {
    grab: (out: string) => {
      if (n++ === 0) {
        writeFileSync(out, "first");
        return Promise.resolve();
      }
      return new Promise<void>(() => {}); // never ends, as a hung `import`
    },
    encode: async (raw: string, png: string) => writeFileSync(png, `png:${readFileSync(raw, "utf8")}`),
  };
  try {
    // timing: the ceiling under test; the capture never ends, so the ceiling is its only way to end
    await assert.rejects(within("settle", settle(capture, file, { timeoutMs: 300, intervalMs: 10 })), /the screenshot did not finish within the 300 ms ceiling/);
    assert.deepEqual(readdirSync(dir), ["01-step.png"]);
    assert.equal(readFileSync(file, "utf8"), "png:first");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
