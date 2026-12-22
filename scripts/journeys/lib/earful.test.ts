import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { speechWav, toneWav, untilExit } from "./earful.ts";

test("a child a signal ended counts as exited, so stop does not wait for it", async () => {
  const child = spawn("sh", ["-c", "kill -KILL $$"]);
  await once(child, "exit");
  assert.equal(child.exitCode, null);
  assert.equal(await untilExit(child), true);
});

test("a child that exits with a code counts as exited", async () => {
  const child = spawn("sh", ["-c", "exit 3"]);
  assert.equal(await untilExit(child), true);
  assert.equal(child.exitCode, 3);
});

test("speech for the meter: each 100 ms window at the level asked for, on the scale Earful's meter reads", () => {
  const levels = [0, 0.5, 0.8, 0.9];
  const file = speechWav(levels);
  assert.equal(file.toString("ascii", 0, 4), "RIFF");
  assert.equal(file.readUInt32LE(40), levels.length * 1600 * 2);
  for (const [w, level] of levels.entries()) {
    let sum = 0;
    for (let i = 0; i < 1600; i++) sum += (file.readInt16LE(44 + (w * 1600 + i) * 2) / 32767) ** 2;
    const rms = Math.sqrt(sum / 1600);
    const read = rms === 0 ? 0 : Math.max(0, (20 * Math.log10(rms) + 60) / 60);
    assert.ok(Math.abs(read - level) < 0.01, `window ${w}: level ${read}, asked ${level}`);
  }
});

test("a tone is the same file it was before speech shared its writer", () => {
  const t = toneWav(1);
  assert.equal(t.readUInt32LE(40), 16_000 * 2);
  assert.equal(t.readInt16LE(44 + 2 * 18), Math.round(Math.sin((2 * Math.PI * 220 * 18) / 16_000) * 0.3 * 32767));
});
