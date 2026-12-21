// Tests of our patches to the vendored sandbox script (UPSTREAM.md): its helper functions, run in bash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const script = readFileSync(join(import.meta.dirname, "sandbox"), "utf8");
const helper = (name: string) => {
  const line = script.split("\n").find((l) => l.startsWith(`${name}() {`));
  assert.ok(line, `sandbox defines ${name}()`);
  return line;
};

/** Runs `body` in bash with `set -euo pipefail` (as the script does) and its helpers; returns stdout lines. */
function bash(body: string): string[] {
  const r = spawnSync("bash", ["-c", `set -euo pipefail\n${helper("ours")}\n${helper("alive")}\n${body}`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split("\n");
}

test("a window that has not exec'd yet counts as alive: its environ lacks what the script exported (CI flake)", { skip: process.platform !== "linux" && "needs /proc" }, () => {
  const out = bash(`
    export HERDR_APP_HOME=/var/tmp/herdr-app-test/home
    ( sleep 0.5; exec sleep 2 ) &
    p=$!
    sleep 0.1
    ours "$p" && echo "ours before exec" || echo "not ours before exec"
    alive "$p" && echo "alive before exec" || echo "dead before exec"
    sleep 0.7
    ours "$p" && echo "ours after exec" || echo "not ours after exec"
    kill "$p"`);
  // The old check (ours) said "died" here; alive does not.
  assert.deepEqual(out, ["not ours before exec", "alive before exec", "ours after exec"]);
});

test("a window that exited counts as dead, also while it is a zombie", { skip: process.platform !== "linux" && "needs /proc" }, () => {
  const out = bash(`
    ( exit 3 ) &
    p=$!
    sleep 0.3
    alive "$p" && echo alive || echo dead
    alive 999999999 && echo alive || echo dead`);
  assert.deepEqual(out, ["dead", "dead"]);
});

const hasMagick = spawnSync("sh", ["-c", "command -v magick"]).status === 0;
// In CI they never skip: a missing tool fails them there.
const noMagick = !hasMagick && !process.env.CI && "needs ImageMagick (the dev shell)";

/** The frames a test hands over as X would (8-bit RGB): a busy picture, or one of two colours only. */
const frames = {
  busy: ["-size", "1400x900", "-seed", "7", "plasma:"],
  twoColours: ["-size", "1400x900", "xc:white", "-fill", "black", "-draw", "rectangle 0,0 600,400"],
};

/**
 * Runs the sandbox script's `args` with `import` replaced by a stand-in that writes `frame` (8-bit RGB) with the
 * options and in the format it is asked for, under a sandbox name of its own; returns the folder they wrote to.
 */
function withFakeImport<T>(frame: string[], body: (dir: string, sandbox: (...args: string[]) => void) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "hvt-sandbox-"));
  const name = `test-${basename(dir)}`;
  try {
    const source = join(dir, "frame.png");
    assert.equal(spawnSync("magick", [...frame, "-depth", "8", source]).status, 0);
    // import -display D -window Herdr [options] <out>: the window options dropped, the rest applied as import would.
    writeFileSync(join(dir, "import"), [
      "#!/usr/bin/env bash",
      "args=()",
      'while (($#)); do case $1 in -display | -window) shift 2 ;; *) args+=("$1"); shift ;; esac; done',
      `exec magick ${JSON.stringify(source)} "\${args[@]}"`,
      "",
    ].join("\n"));
    chmodSync(join(dir, "import"), 0o755);
    // A sandbox that is up has its folder; shot writes its full-size frame there.
    mkdirSync(`/var/tmp/herdr-app-${name}`, { recursive: true });
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, HERDR_APP_SANDBOX: name, DISPLAY: ":0" };
    const sandbox = (...args: string[]) => {
      const r = spawnSync("bash", [join(import.meta.dirname, "sandbox"), ...args], { encoding: "utf8", env });
      assert.equal(r.status, 0, r.stderr);
    };
    return body(dir, sandbox);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`/var/tmp/herdr-app-${name}`, { recursive: true, force: true });
  }
}

/**
 * A PNG's chunks without the times ImageMagick writes (tIME, and the date:create, date:modify and date:timestamp
 * text), which follow the clock and the input file's times: what is left is the picture and how it is stored.
 */
function withoutTimes(png: Buffer): Buffer {
  const kept: Buffer[] = [png.subarray(0, 8)];
  for (let i = 8; i < png.length; ) {
    const length = png.readUInt32BE(i);
    const end = i + 12 + length;
    const type = png.subarray(i + 4, i + 8).toString("latin1");
    const text = png.subarray(i + 8, i + 8 + length).toString("latin1");
    if (!(type === "tIME" || (type === "tEXt" && text.startsWith("date:")))) kept.push(png.subarray(i, end));
    i = end;
  }
  return Buffer.concat(kept);
}

for (const [kind, frame] of Object.entries(frames)) {
  test(`grab writes BMP3, 24 bits, uncompressed, also for a ${kind} frame: a pinned format, so ImageMagick cannot change the raw frames`, { skip: noMagick }, () => {
    withFakeImport(frame, (dir, sandbox) => {
      const raw = join(dir, "raw.bmp");
      sandbox("grab", raw);
      const b = readFileSync(raw);
      assert.equal(b.subarray(0, 2).toString(), "BM");
      assert.equal(b.readUInt32LE(14), 40, "a BITMAPINFOHEADER: BMP3");
      assert.equal(b.readUInt16LE(28), 24, "24 bits a pixel, not a palette");
      assert.equal(b.readUInt32LE(30), 0, "no compression");
    });
  });
}

// A window of many colours, as Herdr's always is (anti-aliased text). shot's full-size PNG of a window of a few colours
// is a palette or 1-bit grey one, so its resize rounds a few pixels otherwise than the resize of grab's 24-bit frame.
test("grab then encode makes the bytes shot makes, but for the times in them", { skip: noMagick }, () => {
  withFakeImport(frames.busy, (dir, sandbox) => {
    const shot = join(dir, "shot.png");
    const raw = join(dir, "raw.bmp");
    const encoded = join(dir, "encoded.png");
    sandbox("shot", shot);
    sandbox("grab", raw);
    sandbox("encode", raw, encoded);
    assert.ok(withoutTimes(readFileSync(shot)).equals(withoutTimes(readFileSync(encoded))), "the screenshot differs from shot's");
  });
});
