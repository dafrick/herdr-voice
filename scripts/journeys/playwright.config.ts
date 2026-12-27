// Playwright Test runs the journeys (ADR 0021, design 2g); only its test runner is used, never a browser. Run them
// with `just journey-run` or `just journey-check`, which go through run.ts.
import { defineConfig } from "@playwright/test";
import { join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import type { JourneyProject } from "./journey.ts";
import { waitMs } from "./lib/herdr.ts";
import { journeyProjects } from "./lib/projects.ts";

const dev = process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev");

export default defineConfig({
  testMatch: "**/*.journey.ts",
  // Real-audio journeys (`add-agent-exploratory-testing`) have their own runner; never these, not even for `all`.
  testIgnore: "**/*.real.journey.ts",
  // One sandbox at a time: lavapipe renders on the CPU, and screenshots must not depend on load.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  // A ceiling against a hung path; every wait inside has its own (waitMs, lib/herdr.ts). On a loaded machine a path
  // takes several times as long as on an idle one.
  timeout: 600_000,
  expect: { timeout: waitMs },
  forbidOnly: true,
  // Fails the run when a path left a sandbox process behind (#158).
  globalTeardown: join(import.meta.dirname, "teardown.ts"),
  outputDir: join(dev, "journeys/results"),
  reporter: [["list"], [join(import.meta.dirname, "reporter.ts")]],
  projects: journeyProjects(repoRoot).map((p) => ({
    name: p.name,
    testDir: join(repoRoot, p.testDir),
    metadata: {
      mods: p.mods.map((m) => ({ name: m.name, dir: join(repoRoot, m.dir), ...(m.overlay ? { overlay: join(repoRoot, m.overlay) } : {}) })),
    } satisfies JourneyProject,
  })),
});
