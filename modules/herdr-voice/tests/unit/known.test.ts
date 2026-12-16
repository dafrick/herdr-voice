// The protocol values the mod names come from the generated tables (mod/lib/known.js).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { known, knownEvents, OUTCOME, SINK, TOPIC } from "../../mod/lib/known.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { ENUMS } from "../../mod/lib/protocol.js";

test("every value the mod names is in the schema's tables", () => {
  assert.equal(OUTCOME.fallback_copied, "fallback_copied");
  assert.equal(SINK["herdr-terminal"], "herdr-terminal");
  assert.deepEqual(Object.values(TOPIC), ["state", "level", "result", "models", "devices"]);
  assert.ok(Object.values(OUTCOME).every((v) => ENUMS.OutcomeCode.includes(v)));
});

test("a value the schema does not have throws, so a rename fails the tests and herdr-app check", () => {
  assert.throws(() => known("OutcomeCode", ["inserted", "pasted"]), /OutcomeCode has no pasted/);
  assert.throws(() => known("Colour", ["red"]), /no enum Colour/);
  assert.throws(() => knownEvents(["event.paused"]), /no event event.paused/);
});
