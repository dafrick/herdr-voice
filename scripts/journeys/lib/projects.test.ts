import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTree } from "../../lib/fixture.ts";
import { journeyProjects } from "./projects.ts";

test("every module with tests/journeys/ is a project with its docs and its mod; the sample is always one", () => {
  const root = makeTree({
    "modules/herdr-voice/tests/journeys/dictate.journey.ts": "",
    "modules/herdr-voice/mod/main.js": "",
    "modules/earful/src/lib.rs": "",
  });
  assert.deepEqual(journeyProjects(root), [
    {
      name: "journey-sample",
      testDir: "scripts/journeys/sample/tests/journeys",
      docs: "scripts/journeys/sample/docs/journeys",
      demo: "scripts/journeys/sample/docs/demo.gif",
      mods: [{ name: "journey-sample", dir: "scripts/journeys/sample/mod" }],
    },
    {
      name: "herdr-voice",
      testDir: "modules/herdr-voice/tests/journeys",
      docs: "modules/herdr-voice/docs/journeys",
      demo: "modules/herdr-voice/docs/demo.gif",
      mods: [{ name: "herdr-voice", dir: "modules/herdr-voice/mod" }],
    },
  ]);
});
