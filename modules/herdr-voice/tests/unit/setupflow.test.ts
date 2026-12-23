// Setup's own state (setup.js) as the person sees it, run in Node against herdr-stubs.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./herdr-stubs.ts";
// @ts-expect-error -- the mod is plain JavaScript without types
const { SetupFlow } = await import("../../mod/setup.js");

const cx = { notify: () => {}, spawn: () => {} };

test("Skip after a failed practice clears its note, so only “You're set” shows (gallery dry run)", () => {
  const flow = new SetupFlow({ journey: false });
  flow.practice.id = "d-1";
  flow.onState({ sessions: [], last_outcome: { id: "d-1", code: "error_mic" } }, cx);
  assert.equal(flow.error, "The practice dictation failed. Try again.");
  flow.finishSetup("skipped");
  assert.equal(flow.error, null);
  assert.ok(!flow.words().includes("The practice dictation failed. Try again."));
});

test("a practice that fails after Skip shows no note either", () => {
  const flow = new SetupFlow({ journey: false });
  flow.practice.id = "d-1";
  flow.finishSetup("skipped");
  flow.onState({ sessions: [], last_outcome: { id: "d-1", code: "error_mic" } }, cx);
  assert.equal(flow.error, null);
  assert.equal(flow.practice.phase, "skipped");
});
