// `just journey-run` and `just journey-check` (ADR 0018, design 2g). Run through scripts/dev.ts, so herdr-app's
// files stay under .dev/ (design 2i).
//
//   node scripts/journeys/run.ts run     check that two sandboxes at once share nothing (isolation-check.ts), then run
//                                        every journey and write each module's docs/journeys/
//   node scripts/journeys/run.ts check   run every journey into a copy of docs/journeys/ and fail on any difference
//
// journey-check writes into a copy of the committed output with the same writer as journey-run, which keeps a
// screenshot that is within tolerance of the committed one. So the copy matches byte for byte unless a graph, an
// assertion, a storyboard or a screenshot beyond the tolerance changed, or a file is missing or left over.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { formatProblem, repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { differences, explainDifference, journeyOf } from "./lib/output.ts";
import { failuresDir, journeyProjects } from "./lib/projects.ts";
import type { JourneyProjectSpec } from "./lib/projects.ts";

const config = join(repoRoot, "scripts/journeys/playwright.config.ts");

function playwright(env: Record<string, string>): number {
  const r = spawnSync("pnpm", ["exec", "playwright", "test", "-c", config], {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", ...env },
  });
  if (r.error) {
    console.error(`pnpm: ${r.error.message}; enter the dev shell (nix develop)`);
    return 127;
  }
  return r.status ?? 1;
}

/** The problems journey-check reports: each differing file, named by its journey. */
export function staleProblems(project: JourneyProjectSpec, committed: string, fresh: string): Problem[] {
  const journeys = [...new Set([...listJourneys(committed), ...listJourneys(fresh)])];
  const what = { missing: "is not committed", extra: "is left over; delete it", changed: "is out of date" };
  return differences(committed, fresh).map((d) => {
    const j = journeyOf(d.file, journeys);
    // A screenshot beyond the tolerance: say what changed, and keep both for a look.
    const why = d.problem === "changed" && d.file.endsWith(".png")
      ? ` (${explainDifference(join(committed, d.file), join(fresh, d.file), join(failuresDir(), project.name), d.file.replace(/[/.]/g, "-"))})`
      : "";
    return {
      file: `${project.docs}/${d.file}`,
      rule: "journey.stale",
      message: `${j ? `journey ${j}: ` : ""}${what[d.problem]}${why}; run \`just journey-run\` and commit the result`,
    };
  });
}

/** The problem journey-check reports for the demo GIF (`committed`, and `fresh` from the run), or null. */
export function demoProblem(project: JourneyProjectSpec, committed: string, fresh: string): Problem | null {
  const has = [existsSync(committed), existsSync(fresh)];
  const what = has[0] && !has[1] ? "is left over; delete it"
    : !has[0] && has[1] ? "is not committed"
    : has[0] && !readFileSync(committed).equals(readFileSync(fresh)) ? "is out of date"
    : null;
  return what && { file: project.demo, rule: "journey.stale", message: `the demo GIF ${what}; run \`just journey-run\` and commit the result` };
}

/** Where journey-check writes a project's demo GIF (playwright.config.ts). */
const freshDemo = (out: string, p: JourneyProjectSpec) => join(out, `${p.name}.demo.gif`);

/** Journey names in a docs/journeys/ folder: its graph files. */
function listJourneys(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
}

/** Why journeys cannot run here, or null when they can: Linux, in the dev shell (herdr-app and lavapipe). */
export function cannotRun(env: NodeJS.ProcessEnv, platform: string = process.platform): string | null {
  if (platform !== "linux") return "journeys run on Linux only (ADR 0018); run them in the dev container";
  if (!env.EARFUL_JOURNEY_VK_ICD) return "EARFUL_JOURNEY_VK_ICD is not set; enter the dev shell (nix develop)";
  const found = spawnSync("sh", ["-c", "command -v herdr-app"], { env }).status === 0;
  return found ? null : "herdr-app not found; enter the dev shell (nix develop)";
}

function main(mode: string | undefined): number {
  if (mode === "run") {
    // The fixture's own check that parallel runs cannot collide; here, not in `just test`, as it starts two windows.
    const isolation = spawnSync("node", ["--test", join(repoRoot, "scripts/journeys/isolation-check.ts")], { cwd: repoRoot, stdio: "inherit" });
    if (isolation.status !== 0) {
      console.error("journey-run: two sandboxes started at once collided (above)");
      return 1;
    }
    return playwright({ JOURNEY_WRITE: "1" });
  }
  if (mode !== "check") {
    console.error("usage: node scripts/journeys/run.ts run | check");
    return 2;
  }
  const why = cannotRun(process.env);
  if (why) {
    // As for every check that cannot run here: a note locally, a failure in CI (CONTRIBUTING.md, Commands).
    console.log(`journey-check: ${process.env.CI ? "cannot run" : "skipped"}: ${why}`);
    return process.env.CI ? 1 : 0;
  }
  const dev = process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev");
  const out = join(dev, "journey-check");
  rmSync(out, { recursive: true, force: true });
  const projects = journeyProjects(repoRoot);
  for (const p of projects) {
    mkdirSync(join(out, p.name), { recursive: true });
    const committed = join(repoRoot, p.docs);
    if (existsSync(committed)) cpSync(committed, join(out, p.name), { recursive: true });
    if (existsSync(join(repoRoot, p.demo))) copyFileSync(join(repoRoot, p.demo), freshDemo(out, p));
  }
  const status = playwright({ JOURNEY_WRITE: "1", JOURNEY_OUT_DIR: out });
  if (status !== 0) {
    console.error("journey-check: a journey failed (above); the UI no longer matches it, or it could not run");
    return 1;
  }
  const problems = projects.flatMap((p) => [
    ...staleProblems(p, join(repoRoot, p.docs), join(out, p.name)),
    ...[demoProblem(p, join(repoRoot, p.demo), freshDemo(out, p))].filter((x) => x !== null),
  ]);
  for (const p of problems) console.error(formatProblem(p));
  if (problems.length) return 1;
  console.log("journey-check: every storyboard is up to date");
  return 0;
}

if (import.meta.main) process.exit(main(process.argv[2]));
