import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTree } from "../../lib/fixture.ts";
import { journeyProjects, storyboardsDir } from "./projects.ts";

test("every module with tests/journeys/ is a project with its demo GIF and its mod; the sample is always one", () => {
  const root = makeTree({
    "modules/herdr-voice/tests/journeys/dictate.journey.ts": "",
    "modules/herdr-voice/mod/main.js": "",
    "modules/earful/src/lib.rs": "",
  });
  assert.deepEqual(journeyProjects(root), [
    {
      name: "journey-sample",
      testDir: "scripts/journeys/sample/tests/journeys",
      demo: "scripts/journeys/sample/docs/demo.gif",
      mods: [{ name: "journey-sample", dir: "scripts/journeys/sample/mod" }],
    },
    {
      name: "herdr-voice",
      testDir: "modules/herdr-voice/tests/journeys",
      demo: "modules/herdr-voice/docs/demo.gif",
      mods: [{ name: "herdr-voice", dir: "modules/herdr-voice/mod" }],
    },
  ]);
});

test("storyboards go to .dev/journeys/storyboards/, one folder per project", () => {
  const saved = process.env.HERDR_VOICE_DEV_DIR;
  process.env.HERDR_VOICE_DEV_DIR = "/x/.dev";
  try {
    assert.equal(storyboardsDir(), "/x/.dev/journeys/storyboards");
  } finally {
    if (saved === undefined) delete process.env.HERDR_VOICE_DEV_DIR;
    else process.env.HERDR_VOICE_DEV_DIR = saved;
  }
});
