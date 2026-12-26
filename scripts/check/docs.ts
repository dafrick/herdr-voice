// `just docs-check`: the root and every module have their documents, CLAUDE.md is only the pointer, AGENTS.md
// points to README and CONTRIBUTING, links in them resolve, and code owners are only in .github/CODEOWNERS, with no
// default owner (ADR 0026, repo-foundation spec "Repo and module documents", repo/code-owners spec).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brokenLinks, isLocalLink, listModules, markdownLinks, report, repoRelative, repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";

const docs = ["README.md", "CONTRIBUTING.md", "AGENTS.md", "CLAUDE.md"];
const codeownersPath = ".github/CODEOWNERS";
/** Patterns that match every file in the repo. */
const catchAll = new Set(["*", "**", "/", "/*", "/**", "**/*", "/**/*"]);
const linkedDocs = ["README.md", "CONTRIBUTING.md", "AGENTS.md"];

function checkFolder(root: string, dir: string): Problem[] {
  const problems: Problem[] = [];
  const at = (name: string) => (dir ? `${dir}/${name}` : name);
  for (const name of docs) {
    if (!existsSync(join(root, at(name)))) {
      problems.push({ file: at(name), rule: "docs.missing-file", message: `${at(name)} is missing` });
    }
  }
  const claude = at("CLAUDE.md");
  if (existsSync(join(root, claude)) && readFileSync(join(root, claude), "utf8").trim() !== "@AGENTS.md") {
    problems.push({ file: claude, rule: "docs.claude-pointer", message: "CLAUDE.md must hold only `@AGENTS.md`" });
  }
  const agents = at("AGENTS.md");
  if (existsSync(join(root, agents))) {
    // Link targets as repo paths, so `./README.md` and `README.md` are the same.
    const targets = markdownLinks(readFileSync(join(root, agents), "utf8"))
      .filter((l) => isLocalLink(l.target))
      .map((l) => repoRelative(root, join(root, dir), l.target.split("#")[0]))
      .filter((p): p is string => p !== null)
      .map((p) => p.replace(/\/$/, ""));
    const required = [at("README.md"), at("CONTRIBUTING.md"), "docs/adrs", "openspec"];
    const missing = required.filter((r) => !targets.some((p) => p === r || p.startsWith(`${r}/`)));
    if (missing.length > 0) {
      problems.push({
        file: agents,
        rule: "docs.agents-pointers",
        message: `AGENTS.md must link to README.md, CONTRIBUTING.md, docs/adrs/ and openspec/; missing: ${missing
          .map((m) => (m.startsWith("docs/adrs") || m === "openspec" ? `${m}/` : m.split("/").pop()))
          .join(", ")}`,
      });
    }
  }
  for (const name of linkedDocs) {
    const file = at(name);
    if (!existsSync(join(root, file))) continue;
    for (const link of brokenLinks(root, file)) {
      problems.push({ file, line: link.line, rule: "docs.broken-link", message: `link to ${link.target} ${link.reason}` });
    }
  }
  return problems;
}

/** Only the owner's paths have a code owner (ADR 0026): no default owner, and no module CODEOWNERS. */
function checkCodeowners(root: string, modules: string[]): Problem[] {
  const problems: Problem[] = [];
  for (const m of modules) {
    const file = `modules/${m}/CODEOWNERS`;
    if (existsSync(join(root, file))) {
      problems.push({
        file,
        rule: "docs.module-codeowners",
        message: `GitHub reads only ${codeownersPath}; put the paths the owner approves there and delete this file (ADR 0026)`,
      });
    }
  }
  const file = join(root, codeownersPath);
  if (!existsSync(file)) {
    return [...problems, { file: codeownersPath, rule: "docs.missing-file", message: `${codeownersPath} is missing` }];
  }
  const current = readFileSync(file, "utf8");
  if (current.includes("\r")) {
    return [...problems, { file: codeownersPath, rule: "docs.line-endings", message: "uses CRLF line endings; save it with LF" }];
  }
  current.split("\n").forEach((raw, i) => {
    const [pattern, ...owners] = raw.trim().split(/\s+/);
    if (catchAll.has(pattern) && owners.length > 0 && !owners[0].startsWith("#")) {
      problems.push({
        file: codeownersPath,
        line: i + 1,
        rule: "docs.codeowners-default",
        message: `\`${pattern}\` gives every file a code owner; list only the paths the owner approves (ADR 0026)`,
      });
    }
  });
  return problems;
}

/** Every problem with the repo's documents under `root`. */
export function checkDocs(root: string): Problem[] {
  const modules = listModules(root);
  return [
    ...checkFolder(root, ""),
    ...modules.flatMap((m) => checkFolder(root, `modules/${m}`)),
    ...checkCodeowners(root, modules),
  ];
}

if (import.meta.main) report("docs-check", checkDocs(repoRoot));
