// The nightly release dry runs (switch-to-transcribe-cpp task 3.12): run only when main moved since the last run
// whose dry run passed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";
import { decide, releaseWorkflows } from "./release-nightly.ts";

/** A fake `gh` for `workflow`: its runs on main, newest first, each with its jobs' conclusions. */
function fakeGh(workflow: string, runs: { id: number; sha: string; jobs: Record<string, string | null> }[]): NodeJS.ProcessEnv {
  const dir = makeTree({});
  writeFileSync(join(dir, "runs"), JSON.stringify({ workflow_runs: runs.map((r) => ({ id: r.id, head_sha: r.sha })) }));
  for (const r of runs) writeFileSync(join(dir, `jobs-${r.id}`), JSON.stringify({ jobs: Object.entries(r.jobs).map(([name, conclusion]) => ({ name, conclusion })) }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$2" in
  repos/o/r/actions/workflows/${workflow}/runs*) cat "${dir}/runs";;
  repos/o/r/actions/runs/*/jobs) id=\${2#repos/o/r/actions/runs/}; cat "${dir}/jobs-\${id%/jobs}";;
  *) exit 1;;
esac
`);
  chmodSync(join(dir, "gh"), 0o755);
  return { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_NAME: "schedule" };
}

test("both releases have a nightly dry run, keyed on their own workflow's dry run job", () => {
  assert.deepEqual(releaseWorkflows, { earful: "earful-release.yml", "herdr-voice": "herdr-voice-release.yml" });
});

test("the nightly dry run is skipped when main has not moved since its dry run passed, and runs when it moved", () => {
  const env = fakeGh("earful-release.yml", [
    { id: 3, sha: "c3", jobs: { "dry run": "failure" } },
    { id: 2, sha: "c2", jobs: { "dry run": "success", journeys: "failure" } },
  ]);
  assert.deepEqual(decide("earful", env, "c2"), { run: false, why: "main is still at c2, whose dry run passed" });
  assert.match(decide("earful", env, "c3").why, /main moved from c2 to c3/);
  assert.equal(decide("herdr-voice", fakeGh("herdr-voice-release.yml", []), "c1").run, true);
});

test("a tag, a run by hand or anything but the schedule always runs, and the decision reaches the workflow", () => {
  const out = join(makeTree({}), "out");
  writeFileSync(out, "");
  const env = { GITHUB_EVENT_NAME: "push", PATH: "/nonexistent", GITHUB_OUTPUT: out };
  assert.deepEqual(decide("earful", env, "c1"), { run: true, why: "started by push" });
  assert.equal(readFileSync(out, "utf8"), "run=true\n");
  assert.throws(() => decide("other" as "earful", env, "c1"), /no release named other/);
});
