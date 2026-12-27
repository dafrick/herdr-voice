// A stand-in journey project for leak.test.ts (#158): one path that starts the sample mod's sandbox and then dies
// part way, as LEAK_FIXTURE says, with the journeys' own fixture and global teardown.
import { defineConfig } from "@playwright/test";
import { join } from "node:path";
import { repoRoot } from "../../../lib/repo.ts";
import type { JourneyProject } from "../../journey.ts";

export default defineConfig({
  testMatch: "*.journey.ts",
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: join(process.env.HERDR_VOICE_DEV_DIR ?? join(repoRoot, ".dev"), "leak-fixture-results"),
  globalTeardown: join(import.meta.dirname, "../../teardown.ts"),
  projects: [{
    name: "fixture",
    testDir: import.meta.dirname,
    metadata: { mods: [{ name: "journey-sample", dir: join(repoRoot, "scripts/journeys/sample/mod") }] } satisfies JourneyProject,
  }],
});
