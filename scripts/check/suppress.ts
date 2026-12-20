// `just suppress-check`: every exception to a checked rule is an inline suppression with a reason (ADR 0002,
// design 2c). Rust is checked by clippy's allow_attributes lints; the other tools' markers, rustfmt's skip attribute and
// the exception lists in deny.toml by this script.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, walkFiles } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { reportTool } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";
import { checkRustSuppressions } from "./rust.ts";

interface Marker {
  name: string;
  pattern: RegExp;
  /** True when the text after the marker (or, for some markers, the line above) gives a reason. */
  hasReason: (rest: string, lineAbove: string) => boolean;
  hint: string;
}

/** Text after a marker, without the end of a block comment. */
const restText = (rest: string) => rest.replace(/\*\/.*$/, "").trim();

// Each pattern is built from parts so that this file does not hold a bare marker itself.
const markers: Marker[] = [
  {
    name: "eslint-" + "disable",
    pattern: new RegExp("eslint-" + String.raw`disable(?:-next-line|-line)?\b(.*)`),
    hasReason: (rest) => /--\s*\S/.test(restText(rest)),
    hint: "add the reason after `--`",
  },
  {
    name: "@ts-" + "expect-error / @ts-" + "ignore",
    pattern: new RegExp("@ts-" + String.raw`(?:expect-error|ignore)\b(.*)`),
    hasReason: (rest) => restText(rest).length > 0,
    hint: "add the reason after the marker",
  },
  {
    name: "gitleaks" + ":allow",
    pattern: new RegExp("gitleaks" + String.raw`:allow\b(.*)`),
    hasReason: (rest) => restText(rest).replace(/^--/, "").trim().length > 0,
    hint: "add the reason after the marker, such as `-- synthetic value for a test`",
  },
  {
    // timing-check's exception (nightly-performance design 4): the reason follows the colon.
    name: "// tim" + "ing:",
    pattern: new RegExp(String.raw`//\s*tim` + String.raw`ing:(.*)`),
    hasReason: (rest) => restText(rest).length > 0,
    hint: "add the reason after the colon, such as `// timing: a lower bound marked before the timer starts`",
  },
  {
    // rustfmt has no reason field, so the reason is a comment on the same line or the line above.
    name: "#[rustfmt" + "::skip]",
    pattern: new RegExp(String.raw`#!?\[rustfmt` + String.raw`::skip[^\]]*\](.*)`),
    hasReason: (rest, lineAbove) => /\/\/\s*\S/.test(rest) || /^\s*\/\/\s*\S/.test(lineAbove),
    hint: "add a // comment with the reason on the same line or the line above",
  },
];

/** Markdown only talks about markers; it has no code a tool reads. */
const isScanned = (file: string) => !file.endsWith(".md");

/** Markers without a reason in every scanned text file under `root`. */
export function checkMarkers(root: string): Problem[] {
  const problems: Problem[] = [];
  for (const file of walkFiles(root).filter(isScanned)) {
    const buf = readFileSync(join(root, file));
    if (buf.includes(0)) continue;
    const lines = buf.toString("utf8").split("\n");
    lines.forEach((line, i) => {
      for (const m of markers) {
        const hit = line.match(m.pattern);
        if (hit && !m.hasReason(hit[1], lines[i - 1] ?? "")) {
          problems.push({ file, line: i + 1, rule: "suppress.reason", message: `${m.name} without a reason; ${m.hint}` });
        }
      }
    });
  }
  return problems;
}

/**
 * The exception lists in a cargo-deny config and how each entry gives its reason: a `reason = "…"` field where
 * cargo-deny has one, otherwise (licence exceptions) a `#` comment on the entry's line or the line above.
 */
const denyLists: Record<string, "field" | "comment"> = {
  "advisories.ignore": "field",
  "bans.skip": "field",
  "bans.skip-tree": "field",
  "bans.deny": "field",
  "licenses.exceptions": "comment",
};

const hasReasonField = (text: string) => /\breason\s*=\s*(["'])\s*[^"'\s]/.test(text);
const isComment = (line: string | undefined) => /^\s*#\s*\S/.test(line ?? "");

/** Entries of deny.toml's exception lists without a reason, in inline arrays or `[[section.key]]` tables. */
export function denyEntriesWithoutReason(file: string, text: string): Problem[] {
  const lines = text.split("\n");
  const problems: Problem[] = [];
  const add = (line: number, list: string, how: "field" | "comment") =>
    problems.push({
      file,
      line,
      rule: "suppress.reason",
      message: how === "field"
        ? `${list} entry without a reason; write it as { …, reason = "…" }`
        : `${list} entry without a reason; add a # comment with the reason on its line or the line above`,
    });
  let section = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const header = line.match(/^\s*\[(\[)?\s*([A-Za-z0-9_.-]+)\s*\]\]?/);
    if (header) {
      section = header[2];
      const how = header[1] ? denyLists[section] : undefined;
      if (how) {
        // An array-of-tables entry: its body runs to the next header.
        let j = i + 1;
        while (j < lines.length && !/^\s*\[/.test(lines[j])) j++;
        const body = lines.slice(i + 1, j).join("\n");
        const ok = how === "field" ? hasReasonField(body) : isComment(lines[i - 1]) || /#\s*\S/.test(line);
        if (!ok) add(i + 1, section, how);
      }
      continue;
    }
    const key = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*\[/);
    const list = key ? `${section}.${key[1]}` : "";
    const how = denyLists[list];
    if (!key || !how) continue;
    // Walk the array's characters, tracking strings, comments and nesting, and check each top-level element.
    let depth = 0;
    let start = -1;
    let quote = "";
    const finish = (rest: string, isTable: boolean, text: string) => {
      const ok = how === "field"
        ? isTable && hasReasonField(text)
        : isComment(lines[start - 1]) || /#\s*\S/.test(rest);
      if (!ok) add(start + 1, list, how);
      start = -1;
    };
    let text = "";
    let end = lines.length - 1;
    scan: for (let j = i; j < lines.length; j++) {
      const l = lines[j];
      for (let k = j === i ? l.indexOf("[") : 0; k < l.length; k++) {
        const c = l[k];
        if (start >= 0) text += c;
        if (quote) {
          if (c === "\\" && quote === '"') {
            k++;
            if (start >= 0) text += l[k] ?? "";
          } else if (c === quote) {
            quote = "";
            if (depth === 1 && start >= 0) finish(l.slice(k + 1), false, text);
          }
          continue;
        }
        if (c === "#") break;
        if (/\s|,/.test(c)) continue;
        if (depth === 1 && start < 0 && c !== "]") {
          start = j;
          text = c;
        }
        if (c === '"' || c === "'") quote = c;
        else if (c === "[" || c === "{") depth++;
        else if (c === "]" || c === "}") {
          depth--;
          if (depth === 1 && c === "}" && start >= 0) finish(l.slice(k + 1), true, text);
          if (depth === 0) {
            end = j;
            break scan;
          }
        }
      }
    }
    i = end;
  }
  return problems;
}

/** Problems in every deny.toml (the repo's, or a module's own). */
function checkDenyFiles(root: string): Problem[] {
  return walkFiles(root)
    .filter((f) => f === "deny.toml" || f.endsWith("/deny.toml"))
    .flatMap((f) => denyEntriesWithoutReason(f, readFileSync(join(root, f), "utf8")));
}

/**
 * Every suppression without a reason: clippy's lints over each Rust workspace, then the other markers. Without
 * `rust` (`--markers-only`, quick-check's text checks) clippy is left out: lint-check runs the same lints.
 */
export function checkSuppressions(root: string, { rust = true }: { rust?: boolean } = {}): ToolProblem[] {
  return [...(rust ? checkRustSuppressions(root) : []), ...checkMarkers(root), ...checkDenyFiles(root)];
}

if (import.meta.main) {
  reportTool("suppress-check", checkSuppressions(repoRoot, { rust: !process.argv.includes("--markers-only") }));
}
