import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../lib/fixture.ts";
import { cannotRun, demoProblem } from "./run.ts";

test("journeys need Linux and the dev shell; elsewhere journey-check says why", () => {
  assert.match(cannotRun({}, "darwin")!, /Linux only/);
  assert.match(cannotRun({ PATH: process.env.PATH }, "linux")!, /EARFUL_JOURNEY_VK_ICD/);
  assert.match(cannotRun({ EARFUL_JOURNEY_VK_ICD: "/x.json", PATH: "/nonexistent" }, "linux")!, /herdr-app not found/);
});

test("journey-check names the demo GIF when it is out of date, not committed or left over", () => {
  const dir = makeTree({});
  const project = { name: "m", testDir: "t", docs: "modules/m/docs/journeys", demo: "modules/m/docs/demo.gif", mods: [] };
  const [committed, fresh] = [join(dir, "committed.gif"), join(dir, "fresh.gif")];
  const message = () => demoProblem(project, committed, fresh)?.message ?? null;
  assert.equal(message(), null);
  writeFileSync(fresh, "gif");
  assert.match(message()!, /is not committed/);
  writeFileSync(committed, "gif");
  assert.equal(message(), null);
  writeFileSync(fresh, "other");
  assert.match(message()!, /is out of date; run `just journey-run`/);
  assert.equal(demoProblem(project, committed, fresh)?.file, "modules/m/docs/demo.gif");
  assert.match(demoProblem(project, committed, join(dir, "none.gif"))!.message, /is left over/);
});
