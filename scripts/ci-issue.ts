// Opens an issue for a failed run, or comments on the open one with the same label, so a failure that repeats every
// night, or every merge, is one issue (add-repo-foundation design 2h, task 3.1c; fast-checks design 6). Run by
// `just model-failure-report`, `just journey-failure-report` and `just main-red-report` in a workflow job with
// GH_TOKEN; the run's link comes from the variables GitHub Actions sets. `--assign-owner` assigns a new issue to the
// repository's owner.
//
//   node scripts/ci-issue.ts <label> <title> <how to reproduce> [--assign-owner]
//
// It also exports the issue calls the performance reports make (nightly-performance design 9): a list with bodies,
// a body read with its comments, and create, edit, comment and close, each through a `gh` that tests can fake.
import { spawnSync } from "node:child_process";

/** Runs gh with `args` and returns its output; throws when gh fails. */
export type Gh = (args: string[]) => string;

export interface ListedIssue {
  number: number;
  title: string;
  body: string;
  closedAt: string | null;
}

/** Creates `label` or updates it, so a first issue never fails on a missing label. */
export function ensureLabel(gh: Gh, label: string, description: string, color: string): void {
  gh(["label", "create", label, "--force", "--description", description, "--color", color]);
}

/** The issues with `label` in `state`, newest first, with their bodies. */
export function listIssues(gh: Gh, label: string, state: "open" | "closed"): ListedIssue[] {
  return JSON.parse(gh(["issue", "list", "--label", label, "--state", state, "--json", "number,title,body,closedAt", "--limit", "100"])) as ListedIssue[];
}

/** An issue's body and its comments, each with its author's login. */
export function viewIssue(gh: Gh, issue: number): { body: string; comments: { author: string; body: string }[] } {
  const v = JSON.parse(gh(["issue", "view", String(issue), "--json", "body,comments"])) as { body: string; comments: { author?: { login?: string } | null; body: string }[] };
  return { body: v.body, comments: v.comments.map((c) => ({ author: c.author?.login ?? "", body: c.body })) };
}

/** Who closed an issue, by login. */
export function closedBy(gh: Gh, repo: string, issue: number): string | undefined {
  return (JSON.parse(gh(["api", `repos/${repo}/issues/${issue}`])) as { closed_by?: { login?: string } | null }).closed_by?.login;
}

/** Opens an issue and returns its number. */
export function createIssue(gh: Gh, issue: { title: string; label: string; body: string; assignee?: string }): number {
  const url = gh(["issue", "create", "--title", issue.title, "--label", issue.label, "--body", issue.body, ...(issue.assignee ? ["--assignee", issue.assignee] : [])]);
  const n = url.trim().match(/\/issues\/(\d+)$/);
  if (!n) throw new Error(`ci-issue: gh issue create printed no issue link: ${url.trim().slice(0, 200)}`);
  return Number(n[1]);
}

export function editIssue(gh: Gh, issue: number, body: string): void {
  gh(["issue", "edit", String(issue), "--body", body]);
}

export function commentIssue(gh: Gh, issue: number, body: string): void {
  gh(["issue", "comment", String(issue), "--body", body]);
}

/** Closes an issue with one comment. */
export function closeIssue(gh: Gh, issue: number, comment: string): void {
  gh(["issue", "close", String(issue), "--comment", comment]);
}

function gh(args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`${r.stdout ?? ""}${r.stderr ?? ""}`.trimEnd());
    console.error(`ci-issue: gh ${args.slice(0, 2).join(" ")} failed`);
    process.exit(1);
  }
  return r.stdout;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const assignOwner = args.includes("--assign-owner");
  const [label, title, reproduce] = args.filter((a) => a !== "--assign-owner");
  if (!label || !title || !reproduce) {
    console.error("usage: node scripts/ci-issue.ts <label> <title> <how to reproduce> [--assign-owner]");
    process.exit(2);
  }
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId, GITHUB_REPOSITORY_OWNER: owner } = process.env;
  if (!server || !repo || !runId) {
    console.error("ci-issue: GITHUB_SERVER_URL, GITHUB_REPOSITORY and GITHUB_RUN_ID are not set; this runs in GitHub Actions");
    process.exit(1);
  }
  const run = `${server}/${repo}/actions/runs/${runId}`;
  if (assignOwner && !owner) {
    console.error("ci-issue: GITHUB_REPOSITORY_OWNER is not set, so there is no owner to assign");
    process.exit(1);
  }
  const body = `The run failed: ${run}\n\n${reproduce} Close this issue when it passes again.`;
  gh(["label", "create", label, "--force", "--description", "Failed CI runs", "--color", "B60205"]);
  const open = gh(["issue", "list", "--label", label, "--state", "open", "--json", "number", "--jq", ".[0].number"]).trim();
  if (open) {
    gh(["issue", "comment", open, "--body", `Failed again: ${run}`]);
    console.log(`ci-issue: commented on #${open}`);
  } else {
    gh(["issue", "create", "--title", title, "--label", label, "--body", body, ...(assignOwner ? ["--assignee", owner!] : [])]);
    console.log("ci-issue: opened an issue");
  }
}
