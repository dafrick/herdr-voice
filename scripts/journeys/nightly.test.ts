import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../lib/fixture.ts";
import { lastPassedCommit, shouldRun } from "./nightly.ts";

/**
 * A fake `gh`: the workflow's runs on main, newest first, each with its jobs' conclusions. Answers
 * `api repos/o/r/actions/workflows/journeys.yml/runs…` and `api repos/o/r/actions/runs/<id>/jobs`.
 */
function fakeGh(runs: { id: number; sha: string; jobs: Record<string, string | null> }[]): NodeJS.ProcessEnv {
  const dir = makeTree({});
  const answers: Record<string, string> = {
    runs: JSON.stringify({ workflow_runs: runs.map((r) => ({ id: r.id, head_sha: r.sha })) }),
    ...Object.fromEntries(runs.map((r) => [`jobs-${r.id}`, JSON.stringify({ jobs: Object.entries(r.jobs).map(([name, conclusion]) => ({ name, conclusion })) })])),
  };
  for (const [k, v] of Object.entries(answers)) writeFileSync(join(dir, k), v);
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$2" in
  repos/o/r/actions/workflows/journeys.yml/runs*) cat "${dir}/runs";;
  repos/o/r/actions/runs/*/jobs) id=\${2#repos/o/r/actions/runs/}; cat "${dir}/jobs-\${id%/jobs}";;
  *) exit 1;;
esac
`);
  chmodSync(join(dir, "gh"), 0o755);
  return { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_NAME: "schedule" };
}

test("the last full run of main is the newest whose journeys job passed, whatever its deploy did", () => {
  const env = fakeGh([
    { id: 3, sha: "c3", jobs: { journeys: "failure", deploy: null } },
    { id: 2, sha: "c2", jobs: { journeys: "success", deploy: "failure" } },
    { id: 1, sha: "c1", jobs: { journeys: "success", deploy: "success" } },
  ]);
  assert.equal(lastPassedCommit(env), "c2");
  assert.equal(lastPassedCommit(fakeGh([{ id: 1, sha: "c1", jobs: { journeys: "failure" } }])), null);
});

test("the nightly run stops when main has not moved since its journeys passed, and runs when it moved", () => {
  const env = fakeGh([{ id: 2, sha: "c2", jobs: { journeys: "success", deploy: "failure" } }]);
  assert.deepEqual(shouldRun(env, "c2"), { run: false, why: "main is still at c2, whose journeys passed" });
  assert.match(shouldRun(env, "c3").why, /main moved from c2 to c3/);
  assert.equal(shouldRun(fakeGh([]), "c1").run, true);
});

test("a run by hand always runs, without asking the API", () => {
  assert.deepEqual(shouldRun({ GITHUB_EVENT_NAME: "workflow_dispatch", PATH: "/nonexistent" }, "c1"), { run: true, why: "started by workflow_dispatch" });
});
