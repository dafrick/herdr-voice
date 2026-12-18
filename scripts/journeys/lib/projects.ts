// The journey projects (design 2g): one per module that has tests/journeys/, plus the runner's own sample. Each
// writes its storyboards to .dev/journeys/storyboards/<project>/ (never committed, ADR 0021), and installs its mod
// (modules/<module>/mod/, named after the module).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { listModules, repoRoot } from "../../lib/repo.ts";
import type { Mod } from "./herdr.ts";

export interface JourneyProjectSpec {
  name: string;
  /** Folder of the journey tests (`*.journey.ts`), relative to the repo root. */
  testDir: string;
  /** The committed demo GIF, rewritten by `journey-run` when a journey of the module is its demo (`journeyOptions.demo`). */
  demo: string;
  mods: Mod[];
}

/** The runner's self-test: a sample mod and a journey with two paths (scripts/journeys/sample/). */
const sample: JourneyProjectSpec = {
  name: "journey-sample",
  testDir: "scripts/journeys/sample/tests/journeys",
  demo: "scripts/journeys/sample/docs/demo.gif",
  mods: [{ name: "journey-sample", dir: "scripts/journeys/sample/mod" }],
};

/** Where screenshots that explain a failure are saved: .dev/journeys/failures/ (the log names each file). */
export function failuresDir(root = repoRoot): string {
  return join(process.env.HERDR_VOICE_DEV_DIR || join(root, ".dev"), "journeys/failures");
}

/** Where a run writes the storyboards: .dev/journeys/storyboards/, with a folder per project and a top index. */
export function storyboardsDir(root = repoRoot): string {
  return join(process.env.HERDR_VOICE_DEV_DIR || join(root, ".dev"), "journeys/storyboards");
}

export function journeyProjects(root: string): JourneyProjectSpec[] {
  const modules = listModules(root)
    .filter((m) => existsSync(join(root, "modules", m, "tests/journeys")))
    .map((m) => ({
      name: m,
      testDir: `modules/${m}/tests/journeys`,
      demo: `modules/${m}/docs/demo.gif`,
      mods: existsSync(join(root, "modules", m, "mod")) ? [{ name: m, dir: `modules/${m}/mod` }] : [],
    }));
  return [sample, ...modules];
}
