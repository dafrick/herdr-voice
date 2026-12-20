// A stand-in journey project for shards.test.ts: two paths that record steps and screenshots as journeys do, with no
// sandbox, so the test can run them in separate shards (blob reports) and merge them with the journey reporter.
import { defineConfig } from "@playwright/test";
import { join } from "node:path";
import type { JourneyProject } from "../../journey.ts";
import { storyboardsDir } from "../../lib/projects.ts";

export default defineConfig({
  testMatch: "*.journey.ts",
  workers: 1,
  retries: 0,
  outputDir: join(storyboardsDir(), "..", "fixture-results"),
  // SHARD_FIXTURE_NO_REPORTER leaves the journey reporter out, so a test can merge without it.
  reporter: process.env.SHARD_FIXTURE_NO_REPORTER ? [["list"]] : [["list"], [join(import.meta.dirname, "../../reporter.ts")]],
  projects: [{
    name: "fixture",
    testDir: import.meta.dirname,
    metadata: { mods: [] } satisfies JourneyProject,
  }],
});
