// `just timing-check`: no push-blocking test depends on elapsed time (nightly-performance design 1 and 4). It
// reads test code line by line and reports clock readings, sleeps and time limits. A line passes when the timing
// call's own argument is a hang ceiling (`sleep(HANG)`), when it carries a `timing:` marker with its reason (or a
// marker stands alone on the line above), or when it is in a fake's file. It is a lint, not a proof: it reads one
// line at a time, so an expression split over lines (`Instant\n::now()`) is not seen.
//
// Until the clean-up of the existing findings is done, it runs as a ratchet: scripts/check/timing-allow.json
// holds one fingerprint per finding of the day it landed (file, rule, SHA-256 of the normalized line, occurrence
// number). Any finding not in it fails, and so does an entry that is no longer found. `just timing-allow-gen`
// removes the entries no longer found; it never adds one.
//
//   node scripts/check/timing.ts [--root <dir>]           check
//   node scripts/check/timing.ts [--root <dir>] --prune   rewrite timing-allow.json without the stale entries
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

interface Rule {
  rule: string;
  pattern: RegExp;
  message: string;
}

const rules: Rule[] = [
  {
    rule: "timing.wall-clock",
    pattern: /\bInstant::now\b|\bSystemTime::now\b|\.elapsed\(\)|\bDate\.now\(\)|\bperformance\.now\(\)/g,
    message: "a test reads the clock; wait for an event, a gate or a fake clock instead",
  },
  {
    rule: "timing.sleep",
    pattern: /\bsleep(?:_until)?\s*\(|\bsetTimeout\s*\(|\bsleep\s+[0-9.]+/g,
    message: "a test sleeps; wait for the state it needs, a gate or a fake clock instead",
  },
  {
    rule: "timing.limit",
    pattern:
      /\bDuration::(?:from_\w+|new)\b|\bSECOND\b|\brecv_timeout\b|\btimeout\s*\(|\btimeout_at\b|\bwait_timeout\b|\bset_(?:read|write)_timeout\b|\binterval\s*\(|\bwaitForTimeout\b|\btimeout(?:Ms)?\s*[:=]\s*[0-9]/g,
    message: "a test sets a time limit; wait up to the suite's hang ceiling (HANG, MODEL_HANG, waitMs) instead",
  },
];

/**
 * In the perf tests only measure.rs reads the clock: its `now()` panics unless the measurements are on, so a pure
 * check that reaches it fails every time. A clock read anywhere else there would get past that guard, so it is a
 * finding even with a `timing:` marker.
 */
const perfDir = "modules/earful/tests/perf/";
const perfClock = "modules/earful/tests/perf/measure.rs";
const perfClockRule: Rule = {
  rule: "timing.perf-clock",
  pattern: /\bInstant::now\b|\bSystemTime::now\b|\.elapsed\(\)/g,
  message: "in tests/perf only measure.rs reads the clock; use measure.rs's now() and ms_since(), which only a measurement may call",
};

/** Names of the hang ceilings, which pass as the argument of a timing call. */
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

const isFake = (file: string) => fakes.some((f) => file === f || (f.endsWith("/") && file.startsWith(f)));
const isTs = (file: string) => /\.(?:m|c)?tsx?$/.test(file);

/** TypeScript read whole: tests, everything under a `tests/` folder, and the journey runner's helpers. */
function tsInScope(file: string): boolean {
  if (/\.(?:test|spec)\.(?:m|c)?tsx?$/.test(file)) return true;
  if (/^(?:modules|scripts)\/(?:.*\/)?tests\//.test(file)) return true;
  if (file.startsWith("scripts/journeys/lib/") || file.startsWith("scripts/journeys/sample/")) return true;
  return file === "scripts/journeys/journey.ts" || file === "scripts/journeys/playwright.config.ts";
}

/**
 * The line with comments and, when `strings` is set, string and char literals blanked to spaces of the same
 * length, so that positions still line up with the line as written. `inBlock` carries a block comment over lines.
 */
function blank(line: string, rust: boolean, strings: boolean, state: BlankState): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    // A Rust raw string, r#"…"#, may hold quotes and span lines; it ends at a quote followed by its hashes.
    if (state.raw !== undefined) {
      const end = `"${state.raw}`;
      if (line.startsWith(end, i)) {
        out += end;
        i += end.length - 1;
        state.raw = undefined;
      } else out += strings ? " " : c;
      continue;
    }
    const raw = rust && !quote && !state.inBlock ? line.slice(i).match(/^b?r(#*)"/) : null;
    if (raw && !/\w/.test(line[i - 1] ?? "")) {
      state.raw = raw[1];
      out += raw[0];
      i += raw[0].length - 1;
      continue;
    }
    if (state.inBlock) {
      if (c === "*" && line[i + 1] === "/") {
        state.inBlock = false;
        out += "  ";
        i++;
      } else out += " ";
      continue;
    }
    if (quote) {
      if (c === "\\") {
        out += strings ? "  " : line.slice(i, i + 2);
        i++;
      } else if (c === quote) {
        quote = "";
        out += c;
      } else out += strings ? " " : c;
      continue;
    }
    if (c === "/" && line[i + 1] === "/") return out + " ".repeat(line.length - i);
    if (c === "/" && line[i + 1] === "*") {
      state.inBlock = true;
      out += "  ";
      i++;
      continue;
    }
    // In Rust a quote starts a char literal only when it closes right after ('a', '\n'); otherwise it is a lifetime.
    const opensQuote = c === '"' || c === "`" || (c === "'" && (!rust || /^'(?:\\.|[^\\'])'/.test(line.slice(i))));
    if (opensQuote) quote = c;
    out += c;
  }
  return out;
}

/** What carries over from one line to the next: an open block comment, or an open raw string and its hashes. */
interface BlankState {
  inBlock: boolean;
  raw?: string;
}

/** The span of a timing call that starts at `at`: through its balanced parentheses, or to the end of the line. */
function callSpan(text: string, at: number): string {
  const open = text.indexOf("(", at);
  if (open < 0) return text.slice(at);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(at, i + 1);
  }
  return text.slice(at);
}

/** A `cfg` attribute that holds for tests only: `#[cfg(test)]`, `#![cfg(test)]`, `#[cfg(all(test, …))]`. */
const cfgTest = /^\s*#(!?)\[\s*cfg\s*\((.*)\)\s*\]/;
/** True when a cfg holds only in tests: `test`, or `all(…)` with `test` among its own terms (not inside any or not). */
function isTestCfg(args: string): boolean {
  const a = args.replace(/\s+/g, "");
  if (a === "test") return true;
  if (!a.startsWith("all(")) return false;
  // Drop nested any(…) and not(…) groups, innermost first, then look for a bare `test` term.
  let rest = a.slice(4, -1);
  for (let prev = ""; prev !== rest; ) {
    prev = rest;
    rest = rest.replace(/\b(?:any|not)\([^()]*\)/g, "");
  }
  return rest.split(",").includes("test");
}

/** The file a `mod name;` in `file` refers to, honouring a `#[path = "…"]` on the lines before it. */
function modFile(root: string, file: string, name: string, path: string | undefined): string | undefined {
  const dir = dirname(file);
  if (path) return join(dir, path);
  const base = /(?:^|\/)(?:lib|main|mod)\.rs$/.test(file) ? dir : file.replace(/\.rs$/, "");
  return [`${base}/${name}.rs`, `${base}/${name}/mod.rs`].find((f) => existsSync(join(root, f)));
}

/** Which lines of each Rust file under `modules/` are test code: all of it, some ranges, or none. */
function rustScopes(root: string, files: string[]): Map<string, "all" | Set<number>> {
  const scopes = new Map<string, "all" | Set<number>>();
  const queue: string[] = [];
  const markAll = (f: string) => {
    if (scopes.get(f) === "all") return;
    scopes.set(f, "all");
    queue.push(f);
  };
  for (const f of files) {
    if (/(?:^|\/)tests\//.test(f) || f.endsWith("/tests.rs")) markAll(f);
  }
  const text = (f: string) => readFileSync(join(root, f), "utf8").split("\n");
  const scan = (f: string) => {
    const lines = text(f);
    const state: BlankState = { inBlock: false };
    const code = lines.map((l) => blank(l, true, true, state));
    const all = scopes.get(f) === "all";
    const ranges = new Set<number>();
    for (let i = 0; i < code.length; i++) {
      const m = code[i].match(cfgTest);
      // Attributes keep their strings: #[path = "…"] needs them, and cfg's own quotes are blanked in `code`.
      if (!m || !isTestCfg(m[2])) {
        // In a test-only file every `mod x;` is test code too.
        const mod = all ? code[i].match(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/) : null;
        if (mod) {
          const path = lines[i - 1]?.match(/#\[path\s*=\s*"([^"]+)"\]/)?.[1];
          const target = modFile(root, f, mod[1], path);
          if (target) markAll(target);
        }
        continue;
      }
      if (m[1] === "!") {
        markAll(f);
        return;
      }
      // The item the attribute is on: skip further attributes, then a `mod x;` names a file; any other item runs
      // to its closing brace, or to its `;`.
      let j = i + 1;
      let path: string | undefined;
      while (j < code.length && /^\s*#\[/.test(code[j])) {
        path ??= lines[j].match(/#\[path\s*=\s*"([^"]+)"\]/)?.[1];
        j++;
      }
      const mod = code[j]?.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/);
      if (mod) {
        const target = modFile(root, f, mod[1], path);
        if (target) markAll(target);
        i = j;
        continue;
      }
      let depth = 0;
      let opened = false;
      let k = i;
      for (; k < code.length; k++) {
        ranges.add(k);
        for (const c of code[k]) {
          if (c === "{") {
            depth++;
            opened = true;
          } else if (c === "}") depth--;
        }
        if ((opened && depth <= 0) || (!opened && k >= j && code[k].includes(";"))) break;
      }
      i = k;
    }
    if (!all && ranges.size) scopes.set(f, ranges);
  };
  for (const f of files) if (!scopes.has(f)) scan(f);
  while (queue.length) scan(queue.shift()!);
  return scopes;
}

/** Per-file aliases: `use … Instant as X`, `use … sleep as x`, `import { setTimeout as x }`. */
function aliasRules(code: string[]): Rule[] {
  const out: Rule[] = [];
  const add = (rule: string, pattern: string) => {
    const base = rules.find((r) => r.rule === rule)!;
    out.push({ rule, pattern: new RegExp(pattern, "g"), message: base.message });
  };
  for (const line of code) {
    for (const m of line.matchAll(/\bInstant\s+as\s+(\w+)/g)) add("timing.wall-clock", String.raw`\b${m[1]}::now\b`);
    for (const m of line.matchAll(/\b(?:sleep|setTimeout)\s+as\s+(\w+)/g)) add("timing.sleep", String.raw`\b${m[1]}\s*\(`);
  }
  return out;
}

/** Every finding in the test code under `root`, in file and line order. */
export function findTimings(root: string): Finding[] {
  const files = walkFiles(root).filter((f) => !isFake(f));
  const rust = rustScopes(root, files.filter((f) => f.startsWith("modules/") && f.endsWith(".rs")));
  const out: Finding[] = [];
  for (const file of files) {
    const scope = file.endsWith(".rs") ? rust.get(file) : isTs(file) && tsInScope(file) ? "all" : undefined;
    if (!scope) continue;
    const isRust = file.endsWith(".rs");
    const lines = readFileSync(join(root, file), "utf8").split("\n");
    const s1: BlankState = { inBlock: false };
    const s2: BlankState = { inBlock: false };
    const noComments = lines.map((l) => blank(l, isRust, false, s1));
    const noStrings = lines.map((l) => blank(l, isRust, true, s2));
    const fileRules = [...rules, ...aliasRules(noStrings)];
    const perfRules = file.startsWith(perfDir) && file !== perfClock ? [perfClockRule, ...aliasRules(noStrings).filter((r) => r.rule === "timing.wall-clock")] : [];
    lines.forEach((line, i) => {
      if (scope !== "all" && !scope.has(i)) return;
      if (!noComments[i].trim()) return;
      // No marker passes these.
      if (perfRules.some((r) => [...noComments[i].matchAll(r.pattern)].length > 0)) {
        out.push({ file, line: i + 1, rule: perfClockRule.rule, text: line });
        return;
      }
      const above = lines[i - 1] ?? "";
      const markedAbove = marker.test(above) && !noComments[i - 1]?.trim();
      if (marker.test(line) || markedAbove) return;
      const hit = new Set<string>();
      for (const r of fileRules) {
        if (hit.has(r.rule)) continue;
        // Only a ceiling inside the call's own parentheses passes, and never one in a string or a comment.
        const inCode = [...noComments[i].matchAll(r.pattern)].some((m) => !ceiling.test(callSpan(noStrings[i], m.index)));
        if (inCode) {
          hit.add(r.rule);
          out.push({ file, line: i + 1, rule: r.rule, text: line });
        }
      }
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

const ruleMessage = (rule: string) => [...rules, perfClockRule].find((r) => r.rule === rule)?.message ?? "";

/** Problems: findings not in `allowed` (`timing.new`) and allowed entries no longer found (`timing.stale`). */
export function ratchet(findings: Finding[], allowed: string[]): Problem[] {
  const allow = new Set(allowed);
  const problems: Problem[] = [];
  const keys = new Set<string>();
  for (const { key, finding } of fingerprinted(findings)) {
    keys.add(key);
    if (!allow.has(key)) {
      const orMark = finding.rule === perfClockRule.rule ? "" : "; or mark an allowed one with `// timing: <reason>`";
      problems.push({ file: finding.file, line: finding.line, rule: "timing.new", message: `${finding.rule}: ${ruleMessage(finding.rule)}${orMark}` });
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
  const at = process.argv.indexOf("--root");
  const root = at >= 0 ? process.argv[at + 1] : repoRoot;
  const findings = findTimings(root);
  if (process.argv.includes("--prune")) {
    const now = new Set(allowEntries(findings));
    const kept = readAllow(root).filter((k) => now.has(k));
    writeAllow(root, kept);
    console.log(`timing-allow-gen: ${kept.length} entries kept`);
  } else {
    report("timing-check", ratchet(findings, readAllow(root)));
  }
}
