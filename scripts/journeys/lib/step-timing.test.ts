import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { recordStepTiming } from "./step-timing.ts";
import type { StepTiming } from "./step-timing.ts";

const line: StepTiming = {
  path: "herdr-voice › herdr-voice/tests/journeys/setup.journey.ts › Setup › By key",
  step: "open",
  kind: "you",
  bodyMs: 12,
  shotMs: 340,
  captures: 3,
  captureMs: 300,
  pauses: 2,
  pauseMs: 40,
  releaseMs: 1,
};

test("the step timing writes nothing unless JOURNEY_STEP_TIMING names a file", () => {
  const dir = mkdtempSync("/tmp/hvt-timing-");
  const file = join(dir, "steps.jsonl");
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    // Unset, empty, or the file named in another variable: no line anywhere, not even in the working folder.
    for (const env of [{}, { JOURNEY_STEP_TIMING: "" }, { JOURNEY_STEP_TIMINGS: file }]) recordStepTiming(env, line);
    assert.equal(existsSync(file), false);
    assert.deepEqual(readdirSync(dir), []);
    // The same call with the variable set writes it, so the calls above were the ones that could have.
    recordStepTiming({ JOURNEY_STEP_TIMING: file }, line);
    assert.equal(existsSync(file), true);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the step timing appends one JSON line per step, the path named by project, file and titles", () => {
  const dir = mkdtempSync("/tmp/hvt-timing-");
  const file = join(dir, "steps.jsonl");
  try {
    recordStepTiming({ JOURNEY_STEP_TIMING: file }, line);
    recordStepTiming({ JOURNEY_STEP_TIMING: file }, { ...line, step: "done" });
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as StepTiming);
    assert.deepEqual(lines, [line, { ...line, step: "done" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
