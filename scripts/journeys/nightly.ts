// `just journey-nightly` (storyboards-as-artifacts design 6), the journeys job of .github/workflows/journeys.yml.
// On the nightly schedule it stops when main's head is the commit of the last run whose journeys job passed
// (whatever its deploy job did, so a Pages outage does not make every night run again); otherwise, and always when
// started by hand, it runs `just journey-check all`. It tells the workflow whether it ran (`ran=true|false` in
// $GITHUB_OUTPUT), so the deploy job publishes only a fresh run.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { cleanGitEnv } from "../lib/tools.ts";

/** The workflow and the job whose success counts as a full run of main. */
export const workflowFile = "journeys.yml";
export const journeysJob = "journeys";

function gh(args: string[], env: NodeJS.ProcessEnv): unknown {
  const r = spawnSync("gh", args, { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${r.error?.message ?? r.stderr}`);
  return JSON.parse(r.stdout);
}

/** The commit of the newest run on main whose journeys job passed, or null when there is none. */
export function lastPassedCommit(env: NodeJS.ProcessEnv): string | null {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set; this runs in GitHub Actions");
  const runs = (gh(["api", `repos/${repo}/actions/workflows/${workflowFile}/runs?branch=main&status=completed&per_page=30`], env) as {
    workflow_runs: { id: number; head_sha: string }[];
  }).workflow_runs;
  for (const run of runs) {
    const jobs = (gh(["api", `repos/${repo}/actions/runs/${run.id}/jobs`], env) as { jobs: { name: string; conclusion: string | null }[] }).jobs;
    if (jobs.some((j) => j.name === journeysJob && j.conclusion === "success")) return run.head_sha;
  }
  return null;
}

/** Whether to run the journeys: by hand always; on the schedule only when main moved since the last full run. */
export function shouldRun(env: NodeJS.ProcessEnv, head: string): { run: boolean; why: string } {
  if (env.GITHUB_EVENT_NAME !== "schedule") return { run: true, why: `started by ${env.GITHUB_EVENT_NAME ?? "hand"}` };
  const last = lastPassedCommit(env);
  if (last === head) return { run: false, why: `main is still at ${head.slice(0, 12)}, whose journeys passed` };
  return { run: true, why: last ? `main moved from ${last.slice(0, 12)} to ${head.slice(0, 12)}` : "no full run of main has passed yet" };
}

function main(): number {
  const env = process.env;
  const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", env: cleanGitEnv() }).stdout.trim();
  const decision = shouldRun(env, head);
  console.log(`journey-nightly: ${decision.run ? "running every journey" : "nothing to do"}: ${decision.why}`);
  const status = decision.run
    ? (spawnSync(env.JUST_EXECUTABLE ?? "just", ["journey-check", "all"], { stdio: "inherit" }).status ?? 1)
    : 0;
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `ran=${decision.run && status === 0}\n`);
  return status;
}

if (import.meta.main) {
  try {
    process.exit(main());
  } catch (e) {
    console.error(`journey-nightly: ${(e as Error).message}`);
    process.exit(1);
  }
}
