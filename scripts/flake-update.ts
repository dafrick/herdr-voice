// `just flake-update-check [--issue]`: lists the flake inputs that have newer revisions than flake.lock pins
// (design 2b; Dependabot cannot update flake.lock). It writes the updated lock to a temporary file and leaves
// flake.lock alone. Without `--issue` it fails when an input is out of date, so you can run it locally. With
// `--issue` (the weekly workflow) it opens or updates one open issue labelled `dependencies` through `gh`, and
// succeeds.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "./lib/repo.ts";

export const issueTitle = "Update flake.lock";
export const issueLabel = "dependencies";

interface Locked {
  rev?: string;
  lastModified?: number;
  owner?: string;
  repo?: string;
  type?: string;
  url?: string;
}

interface Lock {
  nodes: Record<string, { locked?: Locked }>;
}

export interface Change {
  input: string;
  from: Locked;
  to: Locked;
}

/** The inputs whose locked revision differs between two lock files, sorted by name. */
export function lockChanges(before: Lock, after: Lock): Change[] {
  const names = new Set([...Object.keys(before.nodes), ...Object.keys(after.nodes)]);
  const out: Change[] = [];
  for (const input of [...names].sort()) {
    if (input === "root") continue;
    const from = before.nodes[input]?.locked ?? {};
    const to = after.nodes[input]?.locked ?? {};
    if (JSON.stringify(from) !== JSON.stringify(to)) out.push({ input, from, to });
  }
  return out;
}

function describe(l: Locked): string {
  if (!l.rev && !l.url) return "(none)";
  const date = l.lastModified ? ` (${new Date(l.lastModified * 1000).toISOString().slice(0, 10)})` : "";
  return `${l.rev ? l.rev.slice(0, 12) : l.url}${date}`;
}

function compareLink(c: Change): string {
  const { from, to } = c;
  if (to.type !== "github" || !from.rev || !to.rev) return "";
  return ` ([compare](https://github.com/${to.owner}/${to.repo}/compare/${from.rev}...${to.rev}))`;
}

/** One line per change, for the terminal. */
export function changeLines(changes: Change[]): string[] {
  return changes.map((c) => `${c.input}: ${describe(c.from)} -> ${describe(c.to)}`);
}

/** The issue body: what is newer and how to update. */
export function issueBody(changes: Change[]): string {
  return [
    "The weekly `Flake update` workflow found newer revisions of these flake inputs:",
    "",
    ...changes.map((c) => `- \`${c.input}\`: ${describe(c.from)} -> ${describe(c.to)}${compareLink(c)}`),
    "",
    "To update: run `nix flake update` in the dev shell, then `just check`, and open a pull request with the new",
    "`flake.lock`. This issue is updated each week while inputs are behind; close it when the update is merged.",
  ].join("\n");
}

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

/** Opens the update issue, or rewrites the body of the open one. */
function upsertIssue(body: string): void {
  const labels = JSON.parse(gh(["label", "list", "--search", issueLabel, "--json", "name"])) as { name: string }[];
  if (!labels.some((l) => l.name === issueLabel)) {
    gh(["label", "create", issueLabel, "--description", "Dependency updates", "--color", "0366d6"]);
  }
  const open = JSON.parse(
    gh(["issue", "list", "--state", "open", "--label", issueLabel, "--json", "number,title", "--limit", "100"]),
  ) as { number: number; title: string }[];
  const existing = open.find((i) => i.title === issueTitle);
  if (existing) {
    gh(["issue", "edit", String(existing.number), "--body", body]);
    console.log(`flake-update-check: updated issue #${existing.number}`);
  } else {
    process.stdout.write(gh(["issue", "create", "--title", issueTitle, "--label", issueLabel, "--body", body]));
  }
}

function main(args: string[]): void {
  const unknown = args.filter((a) => a !== "--issue");
  if (unknown.length) {
    console.error(`flake-update-check: unknown argument ${unknown[0]}; the only option is --issue`);
    process.exitCode = 2;
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "herdr-voice-flake-"));
  try {
    const newLock = join(dir, "flake.lock");
    execFileSync("nix", ["flake", "update", "--output-lock-file", newLock], { cwd: repoRoot, stdio: "inherit" });
    const before = JSON.parse(readFileSync(join(repoRoot, "flake.lock"), "utf8")) as Lock;
    const after = JSON.parse(readFileSync(newLock, "utf8")) as Lock;
    const changes = lockChanges(before, after);
    if (changes.length === 0) {
      console.log("flake-update-check: every flake input is up to date");
      return;
    }
    for (const line of changeLines(changes)) console.log(line);
    if (args.includes("--issue")) {
      upsertIssue(issueBody(changes));
      return;
    }
    console.error(`flake-update-check: ${changes.length} input${changes.length === 1 ? "" : "s"} out of date; run \`nix flake update\``);
    process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) main(process.argv.slice(2));
