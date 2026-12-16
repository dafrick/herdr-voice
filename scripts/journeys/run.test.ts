import { test } from "node:test";
import assert from "node:assert/strict";
import { cannotRun } from "./run.ts";

test("journeys need Linux and the dev shell; elsewhere journey-check says why", () => {
  assert.match(cannotRun({}, "darwin")!, /Linux only/);
  assert.match(cannotRun({ PATH: process.env.PATH }, "linux")!, /EARFUL_JOURNEY_VK_ICD/);
  assert.match(cannotRun({ EARFUL_JOURNEY_VK_ICD: "/x.json", PATH: "/nonexistent" }, "linux")!, /herdr-app not found/);
});
