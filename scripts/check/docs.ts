// `just docs-check`: the root and every module have their documents, CLAUDE.md is only the pointer, AGENTS.md
// points to README and CONTRIBUTING, links in them resolve, and .github/CODEOWNERS matches what
// `just codeowners-gen` writes (ADR 0003, repo-foundation spec "Repo and module documents").
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brokenLinks, isLocalLink, listModules, markdownLinks, report, repoRelative, repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { codeownersPath, generateCodeowners } from "../codeowners.ts";

const rootDocs = ["README.md", "CONTRIBUTING.md", "AGENTS.md", "CLAUDE.md"];
const moduleDocs = [...rootDocs, "CODEOWNERS"];
const linkedDocs = ["README.md", "CONTRIBUTING.md", "AGENTS.md"];

function checkFolder(root: string, dir: string, docs: string[]): Problem[] {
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

function checkCodeowners(root: string): Problem[] {
  const file = join(root, codeownersPath);
  if (!existsSync(file)) {
    return [{ file: codeownersPath, rule: "docs.missing-file", message: `${codeownersPath} is missing` }];
  }
  const current = readFileSync(file, "utf8");
  if (current.includes("\r")) {
    return [{ file: codeownersPath, rule: "docs.line-endings", message: "uses CRLF line endings; save it with LF" }];
  }
  let expected: string;
  try {
    expected = generateCodeowners(root, current);
  } catch (e) {
    return [{ file: codeownersPath, rule: "docs.codeowners-stale", message: (e as Error).message }];
  }
  if (expected === current) return [];
  return [{
    file: codeownersPath,
    rule: "docs.codeowners-stale",
    message: "does not match the module CODEOWNERS files; run `just codeowners-gen`",
  }];
}

/** Every problem with the repo's documents under `root`. */
export function checkDocs(root: string): Problem[] {
  return [
    ...checkFolder(root, "", rootDocs),
    ...listModules(root).flatMap((m) => checkFolder(root, `modules/${m}`, moduleDocs)),
    ...checkCodeowners(root),
  ];
}

if (import.meta.main) report("docs-check", checkDocs(repoRoot));
