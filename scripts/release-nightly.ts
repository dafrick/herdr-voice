// `just release-nightly-verify <release>` (switch-to-transcribe-cpp task 3.12), the first job of a release workflow's
// nightly dry run. On the schedule it says to skip when main's head is the commit of the last run whose dry run
// passed; otherwise, and for a tag or a run by hand, to run. It tells the workflow (`run=true|false` in
// $GITHUB_OUTPUT); the workflow's other jobs wait for it.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { cleanGitEnv } from "./lib/tools.ts";

/** Each release and its workflow, whose `dry run` job's success counts as a full dry run of main. */
export const releaseWorkflows = { earful: "earful-release.yml", "herdr-voice": "herdr-voice-release.yml" } as const;
export type Release = keyof typeof releaseWorkflows;
export const dryRunJob = "dry run";

function gh(args: string[], env: NodeJS.ProcessEnv): unknown {
  const r = spawnSync("gh", args, { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${r.error?.message ?? r.stderr}`);
  return JSON.parse(r.stdout);
}

/** The commit of the newest run of `workflow` on main whose dry run passed, or null when there is none. */
function lastPassedCommit(workflow: string, env: NodeJS.ProcessEnv): string | null {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set; this runs in GitHub Actions");
  const runs = (gh(["api", `repos/${repo}/actions/workflows/${workflow}/runs?branch=main&status=completed&per_page=30`], env) as {
    workflow_runs: { id: number; head_sha: string }[];
  }).workflow_runs;
  for (const run of runs) {
    const jobs = (gh(["api", `repos/${repo}/actions/runs/${run.id}/jobs`], env) as { jobs: { name: string; conclusion: string | null }[] }).jobs;
    if (jobs.some((j) => j.name === dryRunJob && j.conclusion === "success")) return run.head_sha;
  }
  return null;
}

/** Whether `release`'s workflow runs at `head`, written to $GITHUB_OUTPUT when it is set. */
export function decide(release: Release, env: NodeJS.ProcessEnv, head: string): { run: boolean; why: string } {
  const workflow = releaseWorkflows[release];
  if (!workflow) throw new Error(`there is no release named ${release}; one of ${Object.keys(releaseWorkflows).join(", ")}`);
  let decision: { run: boolean; why: string };
  if (env.GITHUB_EVENT_NAME !== "schedule") decision = { run: true, why: `started by ${env.GITHUB_EVENT_NAME ?? "hand"}` };
  else {
    const last = lastPassedCommit(workflow, env);
    decision =
      last === head
        ? { run: false, why: `main is still at ${head.slice(0, 12)}, whose dry run passed` }
        : { run: true, why: last ? `main moved from ${last.slice(0, 12)} to ${head.slice(0, 12)}` : "no dry run of main has passed yet" };
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `run=${decision.run}\n`);
  return decision;
}

if (import.meta.main) {
  try {
    const release = process.argv[2] as Release;
    const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", env: cleanGitEnv() }).stdout.trim();
    const d = decide(release, process.env, head);
    console.log(`release-nightly ${release}: ${d.run ? "running" : "nothing to do"}: ${d.why}`);
  } catch (e) {
    console.error(`release-nightly: ${(e as Error).message}`);
    process.exit(1);
  }
}
