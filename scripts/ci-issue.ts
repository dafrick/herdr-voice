// Opens an issue for a failed scheduled run, or comments on the open one with the same label, so a failure that
// repeats every night is one issue (add-repo-foundation design 2h, task 3.1c). Run by `just model-failure-report`
// and `just journey-failure-report` in a workflow job with GH_TOKEN; the run's link comes from the variables GitHub Actions sets.
//
//   node scripts/ci-issue.ts <label> <title> <how to reproduce>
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
  const [label, title, reproduce] = process.argv.slice(2);
  if (!label || !title || !reproduce) {
    console.error("usage: node scripts/ci-issue.ts <label> <title> <how to reproduce>");
    process.exit(2);
  }
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = process.env;
  if (!server || !repo || !runId) {
    console.error("ci-issue: GITHUB_SERVER_URL, GITHUB_REPOSITORY and GITHUB_RUN_ID are not set; this runs in GitHub Actions");
    process.exit(1);
  }
  const run = `${server}/${repo}/actions/runs/${runId}`;
  const body = `The scheduled run failed: ${run}\n\n${reproduce} Close this issue when it passes again.`;
  gh(["label", "create", label, "--force", "--description", "Failed scheduled tests", "--color", "B60205"]);
  const open = gh(["issue", "list", "--label", label, "--state", "open", "--json", "number", "--jq", ".[0].number"]).trim();
  if (open) {
    gh(["issue", "comment", open, "--body", `Failed again: ${run}`]);
    console.log(`ci-issue: commented on #${open}`);
  } else {
    gh(["issue", "create", "--title", title, "--label", label, "--body", body]);
    console.log("ci-issue: opened an issue");
  }
}
