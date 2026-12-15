// `just secrets-check`: gitleaks over every commit, the staged changes and the unstaged changes to tracked files,
// with the settings in .gitleaks.toml (ADR 0005, design 2b). It also runs in the pre-commit hook (design 2c), where
// the staged scan is the one that stops a commit. Secrets are never printed, only where they are.
import { join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { reportTool, run } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

interface Finding {
  RuleID: string;
  Description: string;
  File: string;
  StartLine: number;
  Commit: string;
}

/** The three scans: what is committed, what is staged, and what is changed but not staged. */
const scans: { name: string; args: string[] }[] = [
  { name: "commit", args: [] },
  { name: "staged", args: ["--pre-commit", "--staged"] },
  { name: "unstaged", args: ["--pre-commit"] },
];

/** Every secret gitleaks finds in the repo at `root`, one problem per file, line and rule. */
export function checkSecrets(root: string): ToolProblem[] {
  const problems = new Map<string, Problem>();
  for (const scan of scans) {
    const args = ["git", ...scan.args, "--config", join(root, ".gitleaks.toml"), "--redact", "--no-banner"];
    args.push("--log-level", "error", "--report-format", "json", "--report-path", "-", root);
    const r = run("gitleaks", args, { cwd: root });
    if (r.status === 0) continue;
    let findings: Finding[];
    try {
      findings = JSON.parse(r.stdout) as Finding[];
    } catch {
      return [{ file: ".gitleaks.toml", rule: "secrets.gitleaks", message: `gitleaks failed (${scan.name} scan)`, output: r.output }];
    }
    for (const f of findings) {
      const where = f.Commit ? `in commit ${f.Commit.slice(0, 12)}` : `in the ${scan.name} changes`;
      const key = `${f.File}:${f.StartLine}:${f.RuleID}`;
      if (!problems.has(key)) {
        problems.set(key, {
          file: f.File,
          line: f.StartLine,
          rule: `secrets.${f.RuleID}`,
          message: `${f.Description} ${where}; remove it and revoke it (a committed secret stays in history)`,
        });
      }
    }
  }
  return [...problems.values()];
}

if (import.meta.main) reportTool("secrets-check", checkSecrets(repoRoot));
