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

/**
 * Runs the sandbox script's `args` with `import` replaced by a stand-in that writes `frame` (as X would hand it over:
 * 8-bit RGB) in the format it is asked for, under a sandbox name of its own; returns the folder they wrote to.
 */
function withFakeImport<T>(body: (dir: string, sandbox: (...args: string[]) => void) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "hvt-sandbox-"));
  const name = `test-${basename(dir)}`;
  try {
    const frame = join(dir, "frame.png");
    assert.equal(spawnSync("magick", ["-size", "1400x900", "-seed", "7", "plasma:", "-depth", "8", "-type", "TrueColor", frame]).status, 0);
    // import -display D -window Herdr <out>: the last argument is the output, with its format prefix if any.
    writeFileSync(join(dir, "import"), `#!/usr/bin/env bash\nexec magick ${JSON.stringify(frame)} "\${@: -1}"\n`);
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

test("grab writes BMP3, uncompressed: a pinned format, so a new ImageMagick cannot change the raw frames", { skip: noMagick }, () => {
  withFakeImport((dir, sandbox) => {
    const raw = join(dir, "raw.bmp");
    sandbox("grab", raw);
    const b = readFileSync(raw);
    assert.equal(b.subarray(0, 2).toString(), "BM");
    assert.equal(b.readUInt32LE(14), 40, "a BITMAPINFOHEADER: BMP3");
    assert.equal(b.readUInt16LE(28), 24, "24 bits a pixel");
    assert.equal(b.readUInt32LE(30), 0, "no compression");
  });
});

test("grab then encode makes the very bytes shot makes", { skip: noMagick }, () => {
  withFakeImport((dir, sandbox) => {
    const shot = join(dir, "shot.png");
    const raw = join(dir, "raw.bmp");
    const encoded = join(dir, "encoded.png");
    sandbox("shot", shot);
    sandbox("grab", raw);
    sandbox("encode", raw, encoded);
    assert.ok(readFileSync(shot).equals(readFileSync(encoded)), "the screenshot differs from shot's");
  });
});
