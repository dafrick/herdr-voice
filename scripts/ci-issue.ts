// Opens an issue for a failed run, or comments on the open one with the same label, so a failure that repeats every
// night, or every merge, is one issue (add-repo-foundation design 2h, task 3.1c; fast-checks design 6). Run by
// `just model-failure-report`, `just journey-failure-report` and `just main-red-report` in a workflow job with
// GH_TOKEN; the run's link comes from the variables GitHub Actions sets. `--assign-owner` assigns a new issue to the
// repository's owner.
//
//   node scripts/ci-issue.ts <label> <title> <how to reproduce> [--assign-owner]
import { spawnSync } from "node:child_process";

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
