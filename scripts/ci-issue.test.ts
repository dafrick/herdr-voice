import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";

const script = new URL("./ci-issue.ts", import.meta.url).pathname;

/** Runs the script with a fake `gh` that logs its arguments and lists `open` as the open issue numbers. */
function report(open: string, env: Record<string, string> = {}, args = ["model-test", "Nightly model test failed", "Run `just model-test` to reproduce it."]) {
  const dir = makeTree({
    "bin/gh": `#!/bin/sh\necho "$*" >> "$GH_LOG"\ncase "$1 $2" in "issue list") printf '%s' "${open}";; esac\n`,
  });
  chmodSync(join(dir, "bin/gh"), 0o755);
  const log = join(dir, "gh.log");
  const r = spawnSync("node", [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      GH_LOG: log,
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "42",
      ...env,
    },
  });
  let calls: string[] = [];
  let log_ = "";
  try {
    // One line per call; the issue body's further lines are not calls.
    log_ = readFileSync(log, "utf8");
    calls = log_.trim().split("\n").filter((l) => /^(label|issue) /.test(l));
  } catch {
    // no gh call
  }
  return { r, calls, log: log_ };
}

test("opens one labelled issue naming the run when none is open", () => {
  const { r, calls } = report("");
  assert.equal(r.status, 0, r.stderr);
  assert.match(calls[0], /^label create model-test/);
  assert.match(calls[1], /^issue list --label model-test --state open/);
  assert.match(calls[2], /^issue create --title Nightly model test failed --label model-test --body .*https:\/\/github.com\/o\/r\/actions\/runs\/42/);
  assert.equal(calls.length, 3);
});

test("comments on the open issue instead of opening another", () => {
  const { r, calls } = report("17");
  assert.equal(r.status, 0, r.stderr);
  assert.match(calls[2], /^issue comment 17 --body .*actions\/runs\/42/);
  assert.equal(calls.length, 3);
});

test("refuses to run outside GitHub Actions", () => {
  const { r, calls } = report("", { GITHUB_RUN_ID: "" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /GITHUB_RUN_ID/);
  assert.deepEqual(calls, []);
});

test("the issue says how to reproduce the failure, as the recipe gives it", () => {
  const { r, log } = report("", {}, ["journeys", "Nightly journeys failed", "Run `just journey-check all` to reproduce it."]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(log, /issue create --title Nightly journeys failed --label journeys --body .*\n\nRun `just journey-check all` to reproduce it\. Close this issue when it passes again\./s);
});

test("refuses to run without how to reproduce", () => {
  const { r, calls } = report("", {}, ["journeys", "Nightly journeys failed"]);
  assert.equal(r.status, 2);
  assert.deepEqual(calls, []);
});

test("--assign-owner assigns a new issue to the repository's owner, and needs to know who that is", () => {
  const args = ["main-red", "CI failed on main", "Run `just check` at the failed commit.", "--assign-owner"];
  const { r, log } = report("", { GITHUB_REPOSITORY_OWNER: "someone" }, args);
  assert.equal(r.status, 0, r.stderr);
  assert.match(log, /^issue create --title CI failed on main --label main-red --body .* --assignee someone$/ms);
  const missing = report("", { GITHUB_REPOSITORY_OWNER: "" }, args);
  assert.equal(missing.r.status, 1);
  assert.deepEqual(missing.calls, []);
});
