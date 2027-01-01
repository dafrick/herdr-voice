// Shared helpers for the repo scripts: modules, files, globs, Markdown links and problem reports.
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The repo root: two levels above this file (`scripts/lib/`). */
export const repoRoot: string = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Folders never scanned: VCS data, build output, installed packages, dev runtime files. */
const ignoredDirs = new Set([".git", "target", "node_modules", ".dev"]);

/** A problem a check found: where it is, which rule it breaks, and what to do. */
export interface Problem {
  file: string;
  line?: number;
  rule: string;
  message: string;
}

/** Formats a problem as `file[:line]: rule: message`, the form every check prints. */
export function formatProblem(p: Problem): string {
  return `${p.file}${p.line ? `:${p.line}` : ""}: ${p.rule}: ${p.message}`;
}

/** Prints the problems and sets the exit code; returns true when there were none. */
export function report(check: string, problems: Problem[]): boolean {
  for (const p of problems) console.error(formatProblem(p));
  if (problems.length > 0) {
    console.error(`${check}: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
    process.exitCode = 1;
    return false;
  }
  console.log(`${check}: ok`);
  return true;
}

/**
 * Every folder directly in `modules/`, sorted (ADR 0003: modules are found by listing, never by a list). One that holds
 * only build output is what git leaves of a removed module, and is not one.
 */
export function listModules(root: string): string[] {
  const dir = join(root, "modules");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((m) => {
      const entries = readdirSync(join(dir, m));
      return entries.length === 0 || entries.some((e) => !ignoredDirs.has(e));
    })
    .sort();
}

/** Every file under `dir` (relative to `root`, with `/` separators), sorted, skipping ignored folders. */
export function walkFiles(root: string, dir = ""): string[] {
  const out: string[] = [];
  const abs = join(root, dir);
  if (!existsSync(abs)) return out;
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!ignoredDirs.has(e.name)) out.push(...walkFiles(root, rel));
    } else if (e.isFile()) {
      out.push(rel);
    }
  }
  return out.sort();
}

/**
 * Converts a glob from the repo root to a regular expression: `**` matches any number of folders, `*` and `?`
 * match within one path segment.
 */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slashAfter = glob[i + 2] === "/";
      re += slashAfter ? "(?:.*/)?" : ".*";
      i += slashAfter ? 2 : 1;
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/** True when `path` (relative to the repo root) matches `glob`. */
export function globMatches(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path);
}

/** Converts an OS path to the repo's `/`-separated form. */
export function toPosix(path: string): string {
  return path.split(sep).join("/");
}

/** Resolves `path` (absolute, or relative to `cwd`) to a path relative to `root`, or null when outside it. */
export function repoRelative(root: string, cwd: string, path: string): string | null {
  const rel = toPosix(relative(root, resolve(cwd, path)));
  if (rel.startsWith("..") || rel.startsWith("/")) return null;
  return normalize(rel) === "." ? "" : rel;
}

export interface Link {
  target: string;
  line: number;
}

/** Calls `fn` for each line outside fenced code blocks, with its 1-based number. */
function eachProseLine(text: string, fn: (line: string, n: number) => void): void {
  let inFence = false;
  text.split("\n").forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      return;
    }
    if (!inFence) fn(raw, i + 1);
  });
}

/**
 * Markdown links with their line numbers: inline `[text](target)` and reference definitions `[ref]: target`,
 * skipping fenced and inline code.
 */
export function markdownLinks(text: string): Link[] {
  const links: Link[] = [];
  eachProseLine(text, (raw, line) => {
    const def = raw.match(/^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/);
    if (def) {
      links.push({ target: def[1], line });
      return;
    }
    const prose = raw.replace(/`[^`]*`/g, "");
    for (const m of prose.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      links.push({ target: m[1], line });
    }
  });
  return links;
}

/** The anchor GitHub gives a heading: lower case, punctuation dropped, each space a hyphen. */
export function headingSlug(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Every heading anchor in a Markdown text, with GitHub's `-1`, `-2` suffixes for repeated headings. */
export function headingAnchors(text: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  eachProseLine(text, (raw) => {
    const m = raw.match(/^#{1,6}\s+(.*?)\s*#*\s*$/);
    if (!m) return;
    const slug = headingSlug(m[1]);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  });
  return anchors;
}

/** True for links that point into the repo (not a URL or mail address). */
export function isLocalLink(target: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:/i.test(target);
}

export interface BrokenLink extends Link {
  reason: string;
}

/**
 * Links in `file` (relative to `root`) that do not resolve: a file or folder that does not exist, a malformed
 * escape, or a `#heading` anchor that the Markdown target (or `file` itself) does not have.
 */
export function brokenLinks(root: string, file: string): BrokenLink[] {
  const text = readFileSync(join(root, file), "utf8");
  const out: BrokenLink[] = [];
  for (const l of markdownLinks(text)) {
    if (!isLocalLink(l.target)) continue;
    const hash = l.target.indexOf("#");
    const rawPath = hash < 0 ? l.target : l.target.slice(0, hash);
    const anchor = hash < 0 ? "" : l.target.slice(hash + 1);
    let path: string;
    let decodedAnchor: string;
    try {
      path = decodeURIComponent(rawPath);
      decodedAnchor = decodeURIComponent(anchor);
    } catch {
      out.push({ ...l, reason: "has a malformed %-escape" });
      continue;
    }
    const abs = path === "" ? join(root, file) : path.startsWith("/") ? join(root, path) : join(root, dirname(file), path);
    if (!existsSync(abs)) {
      out.push({ ...l, reason: "does not resolve" });
      continue;
    }
    if (decodedAnchor && abs.endsWith(".md") && !isDir(abs)) {
      const target = abs === join(root, file) ? text : readFileSync(abs, "utf8");
      if (!headingAnchors(target).has(decodedAnchor.toLowerCase())) {
        out.push({ ...l, reason: `points to a heading #${decodedAnchor} that does not exist` });
      }
    }
  }
  return out;
}

/** Symbolic links under `dir` (relative to `root`), with the repo path each one points to (null: outside). */
export function walkSymlinks(root: string, dir = ""): { link: string; target: string | null }[] {
  const out: { link: string; target: string | null }[] = [];
  const abs = join(root, dir);
  if (!existsSync(abs)) return out;
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isSymbolicLink()) {
      out.push({ link: rel, target: repoRelative(root, abs, readlinkSync(join(abs, e.name))) });
    } else if (e.isDirectory() && !ignoredDirs.has(e.name)) {
      out.push(...walkSymlinks(root, rel));
    }
  }
  return out;
}

/** True when `path` exists and is a folder. */
export function isDir(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}
