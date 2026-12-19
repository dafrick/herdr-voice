// The stress runner's reading of a run (scripts/stress.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRun, summary } from "./stress.ts";

test("a run adds up the summary lines of its paths", () => {
  const out = [
    'stress: 20 copies, 3 dropped connections, problems shown: ["(the microphone list closed)"], "Connecting to Earful…" shown 1 times',
    "stress: 1 dictations, 1 dropped connections, problems shown: []",
  ].join("\n");
  assert.deepEqual(parseRun(out, false), { passed: false, actions: 21, drops: 4, problems: ["(the microphone list closed)"] });
  assert.deepEqual(parseRun("no summary", false).problems, ["(a path failed before its summary)"]);
  assert.deepEqual(parseRun("no summary", true).problems, []);
});

test("the summary counts runs with a drop, with a problem shown, and failed", () => {
  const runs = [
    { passed: true, actions: 20, drops: 2, problems: [] },
    { passed: false, actions: 9, drops: 1, problems: ["Couldn't reach Earful"] },
    { passed: true, actions: 25, drops: 0, problems: [] },
  ];
  assert.equal(summary(runs), "stress: the connection dropped in 2 of 3 runs (3 drops); the popup showed a problem in 1 of 3; 1 of 3 failed");
});
