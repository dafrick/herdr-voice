import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../lib/fixture.ts";
import { cell, renderSummary, writeSummary } from "./summary.ts";
import type { RunSummary } from "./summary.ts";

const passing: RunSummary = {
  selection: "journeys: every journey (modules/herdr-voice/mod/popup.js changed)",
  commit: "abc123",
  paths: [
    { id: "herdr-voice › modules/herdr-voice/tests/journeys/dictate.journey.ts › J1.1 › By key", reason: "modules/herdr-voice/mod/popup.js changed", status: "passed" },
    { id: "herdr-voice › modules/herdr-voice/tests/journeys/paste.journey.ts › J1.3 › Pasted", reason: "modules/herdr-voice/mod/popup.js changed", status: "passed" },
  ],
};
const failing: RunSummary = { ...passing, paths: [passing.paths[0], { ...passing.paths[1], status: "failed" }] };

/** A fake `gh` that answers the artifact list of run 42 with `artifacts`, and records its arguments. */
function fakeGh(artifacts: { id: number; name: string }[]): { env: Record<string, string>; calls: string } {
  const dir = makeTree({
    gh: `#!/bin/sh\necho "$@" >> "${"$"}{0%/gh}/calls"\necho '${JSON.stringify({ artifacts })}'\n`,
  });
  chmodSync(join(dir, "gh"), 0o755);
  return {
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "42", GITHUB_SERVER_URL: "https://github.com" },
    calls: join(dir, "calls"),
  };
}

test("a passing run: the summary lists each path, its result and why it ran, and links the storyboards artifact", () => {
  const md = renderSummary(passing, "https://github.com/o/r/actions/runs/42/artifacts/7");
  assert.match(md, /\[storyboards\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/42\/artifacts\/7\)/);
  assert.match(md, /\| passed \| herdr-voice › .*dictate\.journey\.ts › J1\.1 › By key \| modules\/herdr-voice\/mod\/popup\.js changed \|/);
  assert.match(md, /2 passed/);
});

test("a failing run names the failing path first and points to its screenshots in the artifact", () => {
  const md = renderSummary(failing, "https://x/artifacts/7");
  assert.match(md, /1 failed, 1 passed/);
  assert.ok(md.indexOf("| failed |") < md.indexOf("| passed |"));
  assert.match(md, /failures\//);
});

test("with no journey run, the summary says so and links nothing", () => {
  const md = renderSummary({ selection: "journeys: no journey selected by the changed files", commit: "c", paths: [] }, null);
  assert.match(md, /No journey ran/);
  assert.doesNotMatch(md, /\]\(/);
});

test("journey-summary looks up the run's storyboards artifact with gh and appends to the job summary", () => {
  const dir = makeTree({ "summary.json": JSON.stringify(failing) });
  const gh = fakeGh([{ id: 3, name: "other" }, { id: 7, name: "storyboards" }]);
  const out = join(dir, "step-summary.md");
  writeSummary(join(dir, "summary.json"), { ...gh.env, GITHUB_STEP_SUMMARY: out });
  const md = readFileSync(out, "utf8");
  assert.match(md, /\[storyboards\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/42\/artifacts\/7\)/);
  assert.match(md, /1 failed/);
  assert.match(readFileSync(gh.calls, "utf8"), /api repos\/o\/r\/actions\/runs\/42\/artifacts/);
});

test("journey-summary without a summary file says journey-check did not get that far", () => {
  const dir = makeTree({});
  const out = join(dir, "step-summary.md");
  writeSummary(join(dir, "none.json"), { ...fakeGh([]).env, GITHUB_STEP_SUMMARY: out });
  assert.match(readFileSync(out, "utf8"), /journey-check did not get as far as selecting journeys/);
});

test("a path title cannot break out of its table cell", () => {
  assert.equal(cell("a | b"), "a \\| b");
  assert.equal(cell("a \\| b"), "a \\\\\\| b");
  assert.equal(cell("one\ntwo\r\nthree"), "one two three");
});

test("the selection line, which names changed files, is escaped like the cells", () => {
  const md = renderSummary({ selection: "journeys: every journey (docs/a|b\\.md changed)", commit: "c", paths: [] }, null);
  assert.match(md, /docs\/a\\\|b\\\\\.md changed/);
});
