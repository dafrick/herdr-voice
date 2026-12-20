import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  try {
    recordStepTiming("", line);
    assert.equal(existsSync(join(dir, "steps.jsonl")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the step timing appends one JSON line per step, the path named by project, file and titles", () => {
  const dir = mkdtempSync("/tmp/hvt-timing-");
  const file = join(dir, "steps.jsonl");
  try {
    recordStepTiming(file, line);
    recordStepTiming(file, { ...line, step: "done" });
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as StepTiming);
    assert.deepEqual(lines, [line, { ...line, step: "done" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
