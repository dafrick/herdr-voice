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
  /**
   * The module's folder, relative to the repo root: its journeys' pictures (`journeyOptions.pictures`) are committed
   * there, and every file in its `docs/` folder is one.
   */
  dir: string;
  mods: Mod[];
}

/** The runner's self-test: a sample mod and a journey with two paths (scripts/journeys/sample/). */
const sample: JourneyProjectSpec = {
  name: "journey-sample",
  testDir: "scripts/journeys/sample/tests/journeys",
  dir: "scripts/journeys/sample",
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

/** Where a run writes a project's pictures, each at its `file`: `<storyboards>/<project>/pictures/`. */
export function picturesDir(projectOut: string): string {
  return join(projectOut, "pictures");
}

/** A module's mod, with its journey overlay (`tests/journeys/overlay/`) when it has one. */
function modOf(root: string, m: string): Mod {
  const overlay = `modules/${m}/tests/journeys/overlay`;
  return existsSync(join(root, overlay)) ? { name: m, dir: `modules/${m}/mod`, overlay } : { name: m, dir: `modules/${m}/mod` };
}

export function journeyProjects(root: string): JourneyProjectSpec[] {
  const modules = listModules(root)
    .filter((m) => existsSync(join(root, "modules", m, "tests/journeys")))
    .map((m) => ({
      name: m,
      testDir: `modules/${m}/tests/journeys`,
      dir: `modules/${m}`,
      mods: existsSync(join(root, "modules", m, "mod")) ? [modOf(root, m)] : [],
    }));
  return [sample, ...modules];
}
