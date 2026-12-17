import { test } from "node:test";
import assert from "node:assert/strict";
import { checkHold } from "./journey.ts";
import { demoFrames, moduleDemo } from "./reporter.ts";

test("the demo GIF shows each step's frames, then its screenshot, captioned with titles, cropped as the journey says", () => {
  const steps = [
    { id: "open", kind: "you" as const, title: "Open", checks: [], hold: 1500 },
    { id: "type", kind: "you" as const, title: "Type", checks: [], frames: [{ hold: 70 }, { caption: "Typed", hold: 80 }] },
  ];
  const crop = { x: 1, y: 2, width: 3, height: 4 };
  assert.deepEqual(demoFrames("demo", { paths: [{ name: "README", steps }], demo: { crop } }), {
    name: "demo",
    look: { width: 800, crop },
    frames: [
      { shot: "open", caption: "Open", hold: 1500 },
      { shot: "type.1", caption: "Type", hold: 70 },
      { shot: "type.2", caption: "Typed", hold: 80 },
      { shot: "type", caption: "Type", hold: undefined },
    ],
  });
  assert.throws(() => demoFrames("demo", { paths: [{ name: "a", steps }, { name: "b", steps }], demo: {} }), /has 2 paths; give it one/);
});

test("only the demo journey may take frames or set hold, and a module has one demo", () => {
  const plain = { kind: "you" as const, title: "Step", checks: [] };
  const demo = { paths: [{ name: "README", steps: [{ id: "a", ...plain, hold: 300 }] }], demo: {} };
  const other = { paths: [{ name: "P", steps: [{ id: "b", ...plain }] }] };
  assert.equal(moduleDemo([["other", other]]), null);
  assert.equal(moduleDemo([["demo", demo], ["other", other]])?.name, "demo");
  assert.throws(() => moduleDemo([["a", demo], ["b", demo]]), /a module has one demo journey; a and b both are/);
  const framed = { paths: [{ name: "P", steps: [{ id: "b", ...plain, frames: [{}] }] }] };
  const held = { paths: [{ name: "P", steps: [{ id: "b", ...plain, hold: 500 }] }] };
  for (const j of [framed, held]) assert.throws(() => moduleDemo([["other", j]]), /journey other: journey.frame\(\) and hold are for the demo journey/);
});

test("a hold is whole milliseconds, at least 20", () => {
  for (const ok of [undefined, 20, 300]) assert.doesNotThrow(() => checkHold(ok, "step"));
  for (const bad of [19, 0, -5, 20.5]) assert.throws(() => checkHold(bad, "step \"x\""), /step "x": hold .*: give whole milliseconds, at least 20/);
});
