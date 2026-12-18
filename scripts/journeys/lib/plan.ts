// What run.ts and the reporter pass each other about a run, in files under .dev/journeys/: the plan (commit and
// each journey's number of paths) and, back, each passing path's protocol traffic. No Playwright here, so run.ts
// can load it where Playwright is not installed (its `plan` mode in a bare checkout).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { storyboardsDir } from "./projects.ts";

/** What run.ts tells the reporter about a run (`JOURNEY_PLAN` names the file). */
export interface Plan {
  commit: string;
  /** Per project, per journey name: how many paths it has in all. */
  totals: Record<string, Record<string, number>>;
}

/** Where the reporter writes each passing path's tags and protocol traffic, for run.ts's coverage check. */
export const trafficFile = (): string => join(storyboardsDir(), "..", "traffic.json");

/** One passing path in `trafficFile`: its id (run.ts `pathId`), tags and the mod's traffic, if it had Earful. */
export interface PathTraffic {
  id: string;
  tags: string[];
  traffic: { methods: string[]; events: string[] } | null;
}

/** The plan of this run, or a plan that names no commit when the run did not come from run.ts. */
export function readPlan(env: NodeJS.ProcessEnv = process.env): Plan {
  const file = env.JOURNEY_PLAN;
  if (file && existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as Plan;
  return { commit: "(not from run.ts)", totals: {} };
}

