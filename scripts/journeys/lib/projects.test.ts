import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTree } from "../../lib/fixture.ts";
import { journeyProjects, storyboardsDir } from "./projects.ts";

test("every module with tests/journeys/ is a project with its folder, where its pictures go, and its mod with its journey overlay when it has one; the sample is always one", () => {
  const root = makeTree({
    "modules/herdr-voice/tests/journeys/dictate.journey.ts": "",
    "modules/herdr-voice/tests/journeys/overlay/lib/journey.js": "",
    "modules/herdr-voice/mod/main.js": "",
    "modules/earful/src/lib.rs": "",
    "modules/other/tests/journeys/a.journey.ts": "",
    "modules/other/mod/main.js": "",
  });
  assert.deepEqual(journeyProjects(root), [
    {
      name: "journey-sample",
      testDir: "scripts/journeys/sample/tests/journeys",
      dir: "scripts/journeys/sample",
      mods: [{ name: "journey-sample", dir: "scripts/journeys/sample/mod" }],
    },
    {
      name: "herdr-voice",
      testDir: "modules/herdr-voice/tests/journeys",
      dir: "modules/herdr-voice",
      mods: [{ name: "herdr-voice", dir: "modules/herdr-voice/mod", overlay: "modules/herdr-voice/tests/journeys/overlay" }],
    },
    { name: "other", testDir: "modules/other/tests/journeys", dir: "modules/other", mods: [{ name: "other", dir: "modules/other/mod" }] },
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
