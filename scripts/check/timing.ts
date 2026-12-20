// `just timing-check`: no push-blocking test depends on elapsed time (nightly-performance design 1 and 4). It
// reads test code line by line and reports clock readings, sleeps and time limits, except on a line that names a
// hang ceiling, carries a `timing:` marker with its reason (on the line or the one above), or is in a fake's file.
//
// Until the clean-up of the existing findings is done, it runs as a ratchet: scripts/check/timing-allow.json
// holds one fingerprint per finding of the day it landed (file, rule, SHA-256 of the normalized line, occurrence
// number). Any finding not in it fails, and so does an entry that is no longer found. `just timing-allow-gen`
// removes the entries no longer found; it never adds one.
//
//   node scripts/check/timing.ts           check
//   node scripts/check/timing.ts --prune   rewrite timing-allow.json without the entries no longer found
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { report, repoRoot, walkFiles } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";

/** One line of test code that reads the clock, sleeps or sets a time limit. */
export interface Finding {
  file: string;
  line: number;
  rule: string;
  /** The line as written, for the fingerprint. */
  text: string;
}

const rules: { rule: string; pattern: RegExp; message: string }[] = [
  {
    rule: "timing.wall-clock",
    pattern: /\bInstant::now\b|\.elapsed\(\)|\bDate\.now\(\)|\bperformance\.now\(\)/,
    message: "a test reads the clock; wait for an event, a gate or a fake clock instead",
  },
  {
    rule: "timing.sleep",
    pattern: /\bsleep(?:_until)?\s*\(|\bsetTimeout\s*\(|\bsleep\s+[0-9.]+/,
    message: "a test sleeps; wait for the state it needs, a gate or a fake clock instead",
  },
  {
    rule: "timing.limit",
    pattern:
      /\bDuration::from_\w+|\bSECOND\b|\brecv_timeout\b|\btimeout\s*\(|\btimeout_at\b|\bwait_timeout\b|\bset_(?:read|write)_timeout\b|\btimeout(?:Ms)?\s*[:=]\s*[0-9]/,
    message: "a test sets a time limit; wait up to the suite's hang ceiling (HANG, MODEL_HANG, waitMs) instead",
  },
];

/** Names of the hang ceilings: a line that uses one passes. */
const ceiling = /\b(?:HANG|MODEL_HANG|waitMs)\b/;

/** A `timing:` marker in a comment; its reason is checked by suppress-check. */
const marker = /\/\/\s*timing:/;

/** Files whose durations are what a fake does, not limits on a test (design 4: short and fixed). */
const fakes = [
  "modules/earful/crates/earful/tests/fixture_http/",
  "modules/earful/crates/earful/tests/fixture_proxy/",
  "modules/earful/crates/earful/src/audio/test_source.rs",
  "modules/herdr-voice/tests/unit/fake-earful.ts",
  "modules/herdr-voice/tests/unit/herdr-stubs.ts",
];

/** How a file is read: all of it, from its `#[cfg(test)]` line on, or not at all. */
function scope(file: string): "all" | "cfg-test" | null {
  if (fakes.some((f) => file === f || (f.endsWith("/") && file.startsWith(f)))) return null;
  if (file.endsWith(".rs")) {
    if (!file.startsWith("modules/")) return null;
    if (/(^|\/)tests\//.test(file) || file.endsWith("/tests.rs")) return "all";
    return "cfg-test";
  }
  if (!file.endsWith(".ts")) return null;
  if (file.endsWith(".test.ts") || file.endsWith(".journey.ts")) return "all";
  if (/^modules\/[^/]+\/tests\/journeys\//.test(file)) return "all";
  if (file.startsWith("scripts/journeys/lib/") || file.startsWith("scripts/journeys/sample/")) return "all";
  if (file === "scripts/journeys/journey.ts" || file === "scripts/journeys/playwright.config.ts") return "all";
  return null;
}

/** The line without a trailing `//` comment, and blank when the whole line is a comment. */
function code(line: string): string {
  const t = line.trim();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return "";
  const at = line.search(/\s\/\/\s/);
  return at >= 0 ? line.slice(0, at) : line;
}

/** Every finding in the test code under `root`, in file and line order. */
export function findTimings(root: string): Finding[] {
  const out: Finding[] = [];
  for (const file of walkFiles(root)) {
    const how = scope(file);
    if (!how) continue;
    const lines = readFileSync(join(root, file), "utf8").split("\n");
    let reading = how === "all";
    lines.forEach((line, i) => {
      if (!reading && /^\s*#\[cfg\(test\)\]/.test(line)) reading = true;
      if (!reading) return;
      const c = code(line);
      if (!c.trim() || ceiling.test(c) || marker.test(line) || marker.test(lines[i - 1] ?? "")) return;
      for (const r of rules) if (r.pattern.test(c)) out.push({ file, line: i + 1, rule: r.rule, text: line });
    });
  }
  return out;
}

/** The fingerprint's hash: SHA-256 of the trimmed line with runs of whitespace collapsed, first 16 hex digits. */
const lineHash = (text: string) =>
  createHash("sha256").update(text.trim().replace(/\s+/g, " ")).digest("hex").slice(0, 16);

/** Each finding with its fingerprint, `<file> <rule> <hash> <n>`, n counting identical lines in the file. */
function fingerprinted(findings: Finding[]): { key: string; finding: Finding }[] {
  const seen = new Map<string, number>();
  return findings.map((finding) => {
    const base = `${finding.file} ${finding.rule} ${lineHash(finding.text)}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { key: `${base} ${n}`, finding };
  });
}

/** The allowlist entries for `findings`, sorted. */
export function allowEntries(findings: Finding[]): string[] {
  return fingerprinted(findings).map((f) => f.key).sort();
}

const ruleMessage = (rule: string) => rules.find((r) => r.rule === rule)?.message ?? "";

/** Problems: findings not in `allowed` (`timing.new`) and allowed entries no longer found (`timing.stale`). */
export function ratchet(findings: Finding[], allowed: string[]): Problem[] {
  const allow = new Set(allowed);
  const problems: Problem[] = [];
  const keys = new Set<string>();
  for (const { key, finding } of fingerprinted(findings)) {
    keys.add(key);
    if (!allow.has(key)) {
      problems.push({ file: finding.file, line: finding.line, rule: "timing.new", message: `${finding.rule}: ${ruleMessage(finding.rule)}; or mark an allowed one with \`// timing: <reason>\`` });
    }
  }
  for (const key of allowed) {
    if (keys.has(key)) continue;
    const [file] = key.split(" ");
    problems.push({ file: allowPath, rule: "timing.stale", message: `${key} is no longer found in ${file}; run \`just timing-allow-gen\` to drop it` });
  }
  return problems;
}

/** The allowlist, relative to the root. */
export const allowPath = "scripts/check/timing-allow.json";

interface AllowFile {
  about: string;
  findings: string[];
}

const about =
  "Findings of timing-check on the day it landed (nightly-performance design 4). Each clean-up removes its entries; nothing is added. Delete this file when it is empty.";

function readAllow(root: string): string[] {
  const p = join(root, allowPath);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as AllowFile).findings : [];
}

function writeAllow(root: string, findings: string[]): void {
  const body: AllowFile = { about, findings };
  writeFileSync(join(root, allowPath), `${JSON.stringify(body, null, 2)}\n`);
}

if (import.meta.main) {
  const findings = findTimings(repoRoot);
  if (process.argv.includes("--prune")) {
    const now = new Set(allowEntries(findings));
    const kept = readAllow(repoRoot).filter((k) => now.has(k));
    writeAllow(repoRoot, kept);
    console.log(`timing-allow-gen: ${kept.length} entries kept`);
  } else {
    report("timing-check", ratchet(findings, readAllow(repoRoot)));
  }
}
