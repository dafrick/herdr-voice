// `just adr-check`: every record in docs/adrs/ follows ADR 0000 and the repo-foundation spec ("ADR check cases").
// Parsing is shared with `just adr-list` (scripts/adr.ts).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brokenLinks, globMatches, walkFiles } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";

export const adrDir = "docs/adrs";
export const factKeys = ["Status", "Date", "Authors", "Scope", "Change", "Supersedes", "Overrides", "Enforced by"];
export const sectionNames = ["Summary", "Context", "Options considered", "Decision", "Consequences", "Links"];
const maxSummaryWords = 100;

/** Handles that belong to agents or bots, never to the people who own a decision (ADR 0000). */
const agentHandles = new Set(["claude", "copilot", "codex", "chatgpt", "openai", "anthropic", "gemini", "devin", "cursor"]);

export interface Fact {
  value: string;
  line: number;
}

export interface Adr {
  file: string;
  /** Number from the file name, or null when the name is malformed. */
  number: string | null;
  /** Number and title from the `# NNNN. Title` line. */
  titleNumber: string | null;
  title: string;
  facts: Map<string, Fact>;
  factOrder: string[];
  sections: { name: string; line: number }[];
  summary: string;
  summaryLine: number;
  text: string;
}

/** Parses a record. `file` is its name inside docs/adrs/. */
export function parseAdr(file: string, text: string): Adr {
  const lines = text.split("\n");
  const titleMatch = lines[0]?.match(/^# (\d{4})\. (.+)$/);
  const facts = new Map<string, Fact>();
  const factOrder: string[] = [];
  const sections: { name: string; line: number }[] = [];
  let summary: string[] = [];
  let summaryLine = 0;
  let current = "";
  lines.forEach((line, i) => {
    const heading = line.match(/^## (.+?)\s*$/);
    if (heading) {
      current = heading[1];
      sections.push({ name: current, line: i + 1 });
      return;
    }
    if (current === "") {
      const fact = line.match(/^- ([A-Za-z ]+): ?(.*)$/);
      if (fact && factKeys.includes(fact[1])) {
        facts.set(fact[1], { value: fact[2].trim(), line: i + 1 });
        factOrder.push(fact[1]);
      }
    } else if (current === "Summary" && line.trim() !== "") {
      if (summary.length === 0) summaryLine = i + 1;
      summary.push(line.trim());
    }
  });
  return {
    file,
    number: file.match(/^(\d{4})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/)?.[1] ?? null,
    titleNumber: titleMatch?.[1] ?? null,
    title: titleMatch?.[2] ?? "",
    facts,
    factOrder,
    sections,
    summary: summary.join(" "),
    summaryLine,
    text,
  };
}

/** Every record file in docs/adrs/ (not the template), sorted. */
export function adrFiles(root: string): string[] {
  const dir = join(root, adrDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "template.md").sort();
}

export function loadAdrs(root: string): Adr[] {
  return adrFiles(root).map((f) => parseAdr(f, readFileSync(join(root, adrDir, f), "utf8")));
}

/** The globs on a Scope line: backticked, comma-separated. Null when the line is malformed. */
export function scopeGlobs(value: string): string[] | null {
  const items = value.split(",").map((s) => s.trim());
  const globs = items.map((s) => s.match(/^`([^`]+)`$/)?.[1]);
  return globs.every((g) => g !== undefined) && globs.length > 0 ? (globs as string[]) : null;
}

/** The record numbers on a Supersedes or Overrides line (`none` or `[NNNN](NNNN-title.md)`, …). */
function recordLinks(value: string): string[] | null {
  if (value === "none") return [];
  const items = value.split(",").map((s) => s.trim());
  const numbers = items.map((s) => s.match(/^\[(\d{4})\]\(\1-[^)]+\.md\)$/)?.[1]);
  return numbers.every((n) => n !== undefined) ? (numbers as string[]) : null;
}

/** The status word and, for `Superseded by [NNNN](…)`, the successor's number. */
export function parseStatus(value: string): { status: string; by?: string } | null {
  if (["Proposed", "Accepted", "Rejected", "Deprecated"].includes(value)) return { status: value };
  const by = value.match(/^Superseded by \[(\d{4})\]\(\1-[^)]+\.md\)$/);
  return by ? { status: "Superseded", by: by[1] } : null;
}

/** True when glob `wide` matches every path glob `narrow` can match, judged by prefix. */
function globCovers(wide: string, narrow: string): boolean {
  if (wide === narrow || wide === "**") return true;
  if (!wide.endsWith("/**")) return false;
  const base = wide.slice(0, -3);
  return narrow === base || narrow.startsWith(`${base}/`);
}

/** True when every glob in `narrow` is covered by some glob in `wide`. */
export function scopeCovers(wide: string[], narrow: string[]): boolean {
  return narrow.every((n) => wide.some((w) => globCovers(w, n)));
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

function sentenceCount(text: string): number {
  return (text.match(/[.!?](?=\s|$)/g) ?? []).length;
}

/** The unchecked task lines (`- [ ]`) of every open OpenSpec change, where planned checks are named. */
export function plannedTaskLines(root: string): string[] {
  const dir = join(root, "openspec", "changes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== "archive")
    .map((e) => join(dir, e.name, "tasks.md"))
    .filter((f) => existsSync(f))
    .flatMap((f) => readFileSync(f, "utf8").split("\n"))
    .filter((l) => /^\s*- \[ \]/.test(l));
}

/** True when `name` appears in backticks in one of `lines`. */
function isPlanned(name: string, lines: string[]): boolean {
  return lines.some((l) => l.includes(`\`${name}\``));
}

/** A check name: `test`, or noun-verb ending in `-check` (ADR 0004). */
function isCheckName(name: string): boolean {
  return name === "test" || /^[a-z0-9]+(?:-[a-z0-9]+)*-check$/.test(name);
}

/** True when `value` is a real calendar date written YYYY-MM-DD. */
function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

function checkOne(adr: Adr, ctx: { files: string[]; recipes: Set<string>; planned: string[] }): Problem[] {
  const file = `${adrDir}/${adr.file}`;
  const problems: Problem[] = [];
  const add = (rule: string, message: string, line?: number) => problems.push({ file, line, rule, message });

  if (adr.titleNumber === null) add("adr.title", "the first line must be `# NNNN. <Decision as a short phrase>`", 1);
  if (adr.number === null) {
    add("adr.file-name", "the file name must be `NNNN-title-in-kebab-case.md`", 1);
  } else if (adr.titleNumber !== null && adr.titleNumber !== adr.number) {
    add("adr.file-name", `the file name says ${adr.number} but the title says ${adr.titleNumber}`, 1);
  }

  if (adr.factOrder.join("|") !== factKeys.join("|")) {
    add("adr.fact-lines", `fact lines must be, in this order: ${factKeys.join(", ")}`);
  }
  const names = adr.sections.map((s) => s.name);
  if (names.join("|") !== sectionNames.join("|")) {
    const missing = sectionNames.filter((s) => !names.includes(s));
    add(
      "adr.sections",
      `sections must be, in this order: ${sectionNames.join(", ")}` + (missing.length ? `; missing: ${missing.join(", ")}` : ""),
    );
  }

  if (names.includes("Summary") && adr.summary === "") {
    add("adr.summary-sentence", "the summary is empty; it must be one sentence", adr.sections.find((s) => s.name === "Summary")?.line);
  }
  if (adr.summary) {
    const sentences = sentenceCount(adr.summary);
    if (sentences !== 1) add("adr.summary-sentence", `the summary must be one sentence, not ${sentences}`, adr.summaryLine);
    const words = wordCount(adr.summary);
    if (words > maxSummaryWords) {
      add("adr.summary-length", `the summary has ${words} words; at most ${maxSummaryWords}`, adr.summaryLine);
    }
  }

  const fact = (k: string) => adr.facts.get(k);

  const status = fact("Status");
  if (status) {
    const parsed = parseStatus(status.value);
    if (!parsed) {
      add("adr.status", `status "${status.value}" must be Proposed, Accepted, Rejected, Deprecated or Superseded by [NNNN](NNNN-title.md)`, status.line);
    } else if (parsed.status === "Proposed") {
      add("adr.proposed", "a Proposed record must not be merged; change its status to Accepted or Rejected", status.line);
    }
  }

  const date = fact("Date");
  if (date && !isDate(date.value)) {
    add("adr.date", `date "${date.value}" must be a real date, YYYY-MM-DD`, date.line);
  }

  const authors = fact("Authors");
  if (authors) {
    const handles = authors.value.split(",").map((s) => s.trim());
    const bad = handles.filter(
      (h) => !/^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(h) || agentHandles.has(h.slice(1).toLowerCase()),
    );
    if (bad.length > 0 || handles.length === 0) {
      add("adr.authors", `Authors must be GitHub handles of people, never an agent; not: ${bad.join(", ")}`, authors.line);
    }
  }

  const scope = fact("Scope");
  if (scope) {
    const globs = scopeGlobs(scope.value);
    if (!globs) {
      add("adr.scope", "Scope must be backticked globs, comma-separated, such as `modules/earful/**`", scope.line);
    } else {
      for (const g of globs) {
        if (!ctx.files.some((f) => globMatches(g, f))) add("adr.scope", `scope \`${g}\` matches no file`, scope.line);
      }
    }
  }

  for (const key of ["Supersedes", "Overrides"]) {
    const f = fact(key);
    if (f && recordLinks(f.value) === null) {
      add(`adr.${key.toLowerCase()}`, `${key} must be \`none\` or links such as [0009](0009-title.md), comma-separated`, f.line);
    }
  }

  const enforced = fact("Enforced by");
  if (enforced) {
    const items = enforced.value.split(",").map((s) => s.trim()).filter(Boolean);
    if (items.length === 0) add("adr.enforced-by", "Enforced by must name checks or `review`", enforced.line);
    for (const item of items) {
      if (item === "review") continue;
      const recipe = item.match(/^`([^`]+)`$/)?.[1];
      if (!recipe) add("adr.enforced-by", `"${item}" must be a backticked check name or review`, enforced.line);
      else if (!isCheckName(recipe)) {
        add("adr.enforced-by", `\`${recipe}\` is not a check: use review, test or a name ending in -check`, enforced.line);
      } else if (!ctx.recipes.has(recipe) && !isPlanned(recipe, ctx.planned)) {
        add(
          "adr.enforced-by",
          `check \`${recipe}\` is neither a just recipe nor named in backticks in an open task of an OpenSpec change`,
          enforced.line,
        );
      }
    }
  }

  return problems;
}

/** Problems between records: numbers, superseding and overrides. */
function checkRelations(adrs: Adr[]): Problem[] {
  const problems: Problem[] = [];
  const byNumber = new Map<string, Adr>();
  for (const adr of adrs) {
    if (!adr.number) continue;
    const other = byNumber.get(adr.number);
    if (other) {
      problems.push({
        file: `${adrDir}/${adr.file}`,
        rule: "adr.number-unique",
        message: `number ${adr.number} is also used by ${other.file}`,
      });
    } else {
      byNumber.set(adr.number, adr);
    }
  }
  for (const adr of adrs) {
    const file = `${adrDir}/${adr.file}`;
    const supersedes = recordLinks(adr.facts.get("Supersedes")?.value ?? "none") ?? [];
    for (const n of supersedes) {
      const old = byNumber.get(n);
      if (old && parseStatus(old.facts.get("Status")?.value ?? "")?.by !== adr.number) {
        problems.push({
          file,
          line: adr.facts.get("Supersedes")?.line,
          rule: "adr.supersedes",
          message: `${adr.number} supersedes ${n}, but ${n}'s status is not "Superseded by [${adr.number}](…)"`,
        });
      }
    }
    const by = parseStatus(adr.facts.get("Status")?.value ?? "")?.by;
    if (by) {
      const next = byNumber.get(by);
      const listed = recordLinks(next?.facts.get("Supersedes")?.value ?? "none") ?? [];
      if (!next || !listed.includes(adr.number ?? "")) {
        problems.push({
          file,
          line: adr.facts.get("Status")?.line,
          rule: "adr.supersedes",
          message: `${adr.number} is superseded by ${by}, but ${by} does not list ${adr.number} under Supersedes`,
        });
      }
    }
    const overrides = recordLinks(adr.facts.get("Overrides")?.value ?? "none") ?? [];
    const scope = scopeGlobs(adr.facts.get("Scope")?.value ?? "") ?? [];
    for (const n of overrides) {
      const wide = byNumber.get(n);
      const wideScope = scopeGlobs(wide?.facts.get("Scope")?.value ?? "") ?? [];
      if (!wide || !scopeCovers(wideScope, scope) || scopeCovers(scope, wideScope)) {
        problems.push({
          file,
          line: adr.facts.get("Overrides")?.line,
          rule: "adr.overrides",
          message: `${adr.number} overrides ${n}, but ${n}'s scope is not broader than ${adr.number}'s`,
        });
      }
    }
  }
  return problems;
}

/**
 * The findings for review: a Proposed record is a note, not a problem, so it can be committed and pushed while its pull
 * request is discussed (the git hooks run `adr-check --allow-proposed`). `just check` and CI run `adr-check` without
 * it, so a pull request that adds a Proposed record cannot merge (ADR 0000).
 */
export function forReview(problems: Problem[]): { problems: Problem[]; notes: Problem[] } {
  return {
    problems: problems.filter((p) => p.rule !== "adr.proposed"),
    notes: problems.filter((p) => p.rule === "adr.proposed"),
  };
}

/**
 * Every problem with the records under `root`. Enforced by may name `review`, one of `recipes` (the just
 * recipes), or a check that an unchecked task of an open OpenSpec change names, so it is planned.
 */
export function checkAdrs(root: string, recipes: string[]): Problem[] {
  const all = loadAdrs(root);
  const crlf = all.filter((a) => a.text.includes("\r"));
  const adrs = all.filter((a) => !a.text.includes("\r"));
  const ctx = { files: walkFiles(root), recipes: new Set(recipes), planned: plannedTaskLines(root) };
  const links = adrs.flatMap((adr) =>
    brokenLinks(root, `${adrDir}/${adr.file}`).map((l) => ({
      file: `${adrDir}/${adr.file}`,
      line: l.line,
      rule: "adr.broken-link",
      message: `link to ${l.target} ${l.reason}`,
    })),
  );
  const lineEndings = crlf.map((adr): Problem => ({
    file: `${adrDir}/${adr.file}`,
    rule: "adr.line-endings",
    message: "uses CRLF line endings; save it with LF (see .gitattributes)",
  }));
  return [...lineEndings, ...adrs.flatMap((adr) => checkOne(adr, ctx)), ...checkRelations(adrs), ...links].sort(
    (a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0),
  );
}
