// Tests of our patches to the vendored sandbox script (UPSTREAM.md): its helper functions, run in bash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
