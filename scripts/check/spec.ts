// `just spec-check`, the archive rule (ADR 0001, ADR 0002, design 2c): an open change whose tasks are all ticked has
// shipped and must be archived, in its own pull request. `openspec validate` covers the rest of spec-check.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { report, repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";

/** The text without fenced code blocks, whose `- [ ]` lines are examples, not tasks. */
function withoutFences(text: string): string {
  let fence: string | null = null;
  return text
    .split("\n")
    .filter((line) => {
      const m = line.match(/^\s*(`{3,}|~{3,})/);
      if (fence === null) {
        if (m) fence = m[1][0];
        return !m;
      }
      if (m && m[1][0] === fence) fence = null;
      return false;
    })
    .join("\n");
}

/** Open changes (not `archive/`) whose tasks.md has at least one task and every task ticked. */
export function checkArchive(root: string): Problem[] {
  const dir = join(root, "openspec", "changes");
  if (!existsSync(dir)) return [];
  const problems: Problem[] = [];
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== "archive")
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    const file = join(dir, name, "tasks.md");
    if (!existsSync(file)) continue;
    const tasks = [...withoutFences(readFileSync(file, "utf8")).matchAll(/^\s*[-*]\s+\[([ xX])\]/gm)].map((m) => m[1]);
    if (tasks.length === 0 || tasks.some((t) => t === " ")) continue;
    problems.push({
      file: `openspec/changes/${name}/tasks.md`,
      rule: "spec.archive",
      message: `every task of change ${name} is ticked; archive it with \`openspec archive ${name} --yes\` in its own pull request`,
    });
  }
  return problems;
}

if (import.meta.main) report("spec-check", checkArchive(repoRoot));
