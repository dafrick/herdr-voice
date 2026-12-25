// The ADR tool (ADR 0000, design 2a): `just adr-new "Title"`, `just adr-list [path] [--verbose] [--json]`,
// `just adr-check`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatProblem, globMatches, isDir, report, repoRelative, repoRoot } from "./lib/repo.ts";
import { adrDir, adrFiles, checkAdrs, factKeys, forReview, parseAdr, scopeGlobs } from "./check/adr.ts";
import type { Adr } from "./check/adr.ts";

const usage = `usage:
  adr.ts new "<title>"                     start a record from docs/adrs/template.md
  adr.ts list [path] [--verbose] [--json]  list records, optionally only those whose scope covers path
  adr.ts check [--allow-proposed]          check every record (ADR 0000); with the flag (the git hooks), a Proposed
                                           record is a note, not a failure`;

class UsageError extends Error {}

/** A file-name slug: lower case, words joined by hyphens. */
export function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Today's date in local time, as YYYY-MM-DD. */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Creates the next record from the template; returns its path relative to `root`. */
export function newAdr(root: string, title: string, date: string): string {
  const clean = title.trim();
  if (!clean || !slugify(clean)) throw new UsageError("adr new needs a title, such as \"Add a Unix socket transport\"");
  const numbers = adrFiles(root).map((f) => Number(f.slice(0, 4))).filter((n) => !Number.isNaN(n));
  const number = String(numbers.length ? Math.max(...numbers) + 1 : 0).padStart(4, "0");
  const path = `${adrDir}/${number}-${slugify(clean)}.md`;
  if (existsSync(join(root, path))) throw new Error(`${path} already exists`);
  const text = readFileSync(join(root, adrDir, "template.md"), "utf8")
    .replace(/^# NNNN\. .*$/m, `# ${number}. ${clean}`)
    .replace(/^- Status: .*$/m, "- Status: Proposed")
    .replace(/^- Date: .*$/m, `- Date: ${date}`);
  writeFileSync(join(root, path), text);
  return path;
}

/** What `adr new` prints after the path: how to finish the record (ADR 0000 has the reasons). */
export const nextSteps = `Next:
- Fill it in as ADR 0000 (docs/adrs/0000-record-architecture-decisions.md) says: the decision and its rules only;
  test cases, values, names and procedures go in the OpenSpec change.
- Authors: the GitHub handles of the people who make the decision, never an agent.
- Rules use MUST, SHOULD and MAY; Enforced by names review, test or the *-check recipes that cover them.
- A narrower record overrides a broader one only by listing it under Overrides.
- Status stays Proposed while the pull request is discussed; set it to Accepted or Rejected before it merges
  (the git hooks let a Proposed record through; adr-check in just check and CI fails on it).
- just adr-check checks the format; just adr-list <path> shows which records apply to a file.`;

interface ListOptions {
  path?: string;
  verbose?: boolean;
  json?: boolean;
  /** Folder `path` is relative to; defaults to `root`. */
  cwd?: string;
}

/** Removes Markdown code and link markup from a fact value for display. */
function plain(value: string): string {
  return value.replace(/`([^`]*)`/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

const list = (value: string) => (value === "none" ? [] : plain(value).split(",").map((s) => s.trim()).filter(Boolean));

function record(adr: Adr) {
  const fact = (k: string) => adr.facts.get(k)?.value ?? "";
  return {
    number: adr.number ?? adr.titleNumber ?? "????",
    title: adr.title,
    file: `${adrDir}/${adr.file}`,
    status: plain(fact("Status")),
    date: fact("Date"),
    authors: list(fact("Authors")),
    scope: scopeGlobs(fact("Scope")) ?? [],
    change: fact("Change"),
    supersedes: list(fact("Supersedes")),
    overrides: list(fact("Overrides")),
    enforcedBy: list(fact("Enforced by")),
    summary: adr.summary,
  };
}

/** True when a scope covers `path`; a folder is covered when anything inside it could be. */
function covers(globs: string[], path: string, folder: boolean): boolean {
  return globs.some((g) => globMatches(g, path) || (folder && globMatches(g, `${path}/_`)));
}

/** The text `adr list` prints. Reads only the top of each record, down to the summary. */
export function listAdrs(root: string, opts: ListOptions): string {
  let adrs = adrFiles(root).map((f) => {
    const text = readFileSync(join(root, adrDir, f), "utf8");
    return parseAdr(f, text.split(/^## Context/m)[0]);
  });
  if (opts.path !== undefined) {
    const cwd = opts.cwd ?? root;
    const rel = repoRelative(root, cwd, opts.path);
    if (rel === null) throw new UsageError(`${opts.path} is outside the repo`);
    const folder = opts.path.endsWith("/") || isDir(join(root, rel));
    const path = rel.replace(/\/$/, "");
    adrs = adrs.filter((a) => rel === "" || covers(scopeGlobs(a.facts.get("Scope")?.value ?? "") ?? [], path, folder));
  }
  const records = adrs.map(record);
  if (opts.json) return `${JSON.stringify(records, null, 2)}\n`;
  if (records.length === 0) return "0 records\n";
  if (opts.verbose) {
    const width = Math.max(...factKeys.map((k) => k.length), "Summary".length) + 3;
    const label = (k: string) => `  ${`${k}:`.padEnd(width)}`;
    return records
      .map((r, i) => {
        const adr = adrs[i];
        const facts = factKeys.map((k) => `${label(k)}${plain(adr.facts.get(k)?.value ?? "")}`);
        return [`${r.number}  ${r.title}`, ...facts, `${label("Summary")}${r.summary}`].join("\n");
      })
      .join("\n\n")
      .concat("\n");
  }
  const width = Math.max(...records.map((r) => r.status.length));
  return records.map((r) => `${r.number}  ${r.status.padEnd(width)}  ${r.title}`).join("\n").concat("\n");
}

/** The just recipes, which are the checks an ADR's Enforced by line may name. */
function justRecipes(root: string): string[] {
  const just = process.env.JUST_EXECUTABLE || "just";
  return execFileSync(just, ["--justfile", join(root, "justfile"), "--summary"], { encoding: "utf8" })
    .trim()
    .split(/\s+/);
}

function main(args: string[]): void {
  const [command, ...rest] = args;
  if (command === "new") {
    if (rest.length !== 1) throw new UsageError("adr new takes one title");
    console.log(newAdr(repoRoot, rest[0], today()));
    console.log(nextSteps);
  } else if (command === "list") {
    const opts: ListOptions = { cwd: process.cwd() };
    for (const a of rest) {
      if (a === "--verbose") opts.verbose = true;
      else if (a === "--json") opts.json = true;
      else if (a.startsWith("-")) throw new UsageError(`unknown flag ${a}`);
      else if (opts.path === undefined) opts.path = a;
      else throw new UsageError("adr list takes at most one path");
    }
    process.stdout.write(listAdrs(repoRoot, opts));
  } else if (command === "check") {
    const allowProposed = rest.length === 1 && rest[0] === "--allow-proposed";
    if (rest.length && !allowProposed) throw new UsageError("adr check takes only --allow-proposed");
    const problems = checkAdrs(repoRoot, justRecipes(repoRoot));
    if (!allowProposed) {
      report("adr-check", problems);
    } else {
      const review = forReview(problems);
      for (const n of review.notes) console.log(`note: ${formatProblem(n)} (CI fails on it until the record is decided)`);
      report("adr-check", review.problems);
    }
  } else {
    throw new UsageError(command ? `unknown command ${command}` : "missing command");
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    if (e instanceof UsageError) {
      console.error(usage);
      process.exitCode = 2;
    } else {
      process.exitCode = 1;
    }
  }
}

