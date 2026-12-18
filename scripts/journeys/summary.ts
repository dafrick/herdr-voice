// `just journey-summary-report` (storyboards-as-artifacts design 6): the last step of CI's check job, also after a failure.
// It appends to the job summary the journeys journey-check ran, each one's result and why it ran, and a link to the
// run's `storyboards` artifact, looked up with `gh` and the job's read-only token (`actions: read`).
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../lib/repo.ts";

/** What journey-check writes for the summary: `.dev/journeys/summary.json`. */
export interface RunSummary {
  selection: string;
  commit: string;
  paths: { id: string; reason: string; status: "passed" | "failed" | "not run" }[];
}

/** Where journey-check writes the run's summary. */
export const summaryFile = (dev = process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev")): string => join(dev, "journeys/summary.json");

/** The name of the artifact CI's check job uploads (.github/workflows/ci.yml). */
export const artifactName = "storyboards";

/** Text as one Markdown table cell: backslashes first, so an escaped `|` cannot be undone by the text's own `\`. */
export const cell = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** The job summary in Markdown; `link` is the artifact's page, or null when there is none. */
export function renderSummary(s: RunSummary, link: string | null): string {
  const lines = ["## User journeys", "", cell(s.selection.split("\n").map((l) => l.trim()).filter(Boolean).join("; ")), ""];
  if (s.paths.length === 0) return `${[...lines, "No journey ran, so there are no storyboards for this run."].join("\n")}\n`;
  const order = { failed: 0, "not run": 1, passed: 2 } as const;
  const count = (k: keyof typeof order) => s.paths.filter((p) => p.status === k).length;
  const counts = (["failed", "not run", "passed"] as const).filter((k) => count(k)).map((k) => `${count(k)} ${k}`).join(", ");
  lines.push(`${counts}, at ${s.commit}.`, "");
  if (link) {
    lines.push(`Storyboards: [${artifactName}](${link}) (a zip: open \`storyboards/index.html\`${count("failed") ? "; the failing paths' screenshots are in `failures/`" : ""}).`, "");
  } else {
    lines.push(`The \`${artifactName}\` artifact was not found for this run.`, "");
  }
  lines.push("| Result | Path | Why it ran |", "| --- | --- | --- |");
  for (const p of [...s.paths].sort((a, b) => order[a.status] - order[b.status])) lines.push(`| ${p.status} | ${cell(p.id)} | ${cell(p.reason)} |`);
  return `${lines.join("\n")}\n`;
}

/** The page of this run's storyboards artifact, from the Actions API through `gh`, or null. */
export function artifactLink(env: NodeJS.ProcessEnv): string | null {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_SERVER_URL: server = "https://github.com" } = env;
  if (!repo || !run) return null;
  const r = spawnSync("gh", ["api", `repos/${repo}/actions/runs/${run}/artifacts`], { encoding: "utf8", env });
  if (r.status !== 0) {
    console.error(`journey-summary: gh could not list the run's artifacts: ${r.error?.message ?? r.stderr}`);
    return null;
  }
  const found = (JSON.parse(r.stdout) as { artifacts: { id: number; name: string }[] }).artifacts.find((a) => a.name === artifactName);
  return found ? `${server}/${repo}/actions/runs/${run}/artifacts/${found.id}` : null;
}

/** Appends the summary to `$GITHUB_STEP_SUMMARY` (or prints it, outside CI). */
export function writeSummary(file: string, env: NodeJS.ProcessEnv = process.env): void {
  const md = existsSync(file)
    ? (() => {
        const s = JSON.parse(readFileSync(file, "utf8")) as RunSummary;
        return renderSummary(s, s.paths.length ? artifactLink(env) : null);
      })()
    : "## User journeys\n\njourney-check did not get as far as selecting journeys; see the check step's log.\n";
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, md);
  else console.log(md);
}

if (import.meta.main) writeSummary(summaryFile());
