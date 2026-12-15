// `just suppress-check`: every exception to a checked rule is an inline suppression with a reason (ADR 0002,
// design 2c). Rust is checked by clippy's allow_attributes lints; the other tools' markers by this script.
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
  /** True when the text after the marker gives a reason. */
  hasReason: (rest: string) => boolean;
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
];

/** Markdown only talks about markers; it has no code a tool reads. */
const isScanned = (file: string) => !file.endsWith(".md");

/** Markers without a reason in every scanned text file under `root`. */
export function checkMarkers(root: string): Problem[] {
  const problems: Problem[] = [];
  for (const file of walkFiles(root).filter(isScanned)) {
    const buf = readFileSync(join(root, file));
    if (buf.includes(0)) continue;
    buf.toString("utf8").split("\n").forEach((line, i) => {
      for (const m of markers) {
        const hit = line.match(m.pattern);
        if (hit && !m.hasReason(hit[1])) {
          problems.push({ file, line: i + 1, rule: "suppress.reason", message: `${m.name} without a reason; ${m.hint}` });
        }
      }
    });
  }
  return problems;
}

/** Every suppression without a reason: clippy's lints over each Rust workspace, then the other markers. */
export function checkSuppressions(root: string): ToolProblem[] {
  return [...checkRustSuppressions(root), ...checkMarkers(root)];
}

if (import.meta.main) reportTool("suppress-check", checkSuppressions(repoRoot));
