// Shared helpers for the repo scripts: modules, files, globs, Markdown links and problem reports.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

/** Every folder directly in `modules/`, sorted (ADR 0003: modules are found by listing, never by a list). */
export function listModules(root: string): string[] {
  const dir = join(root, "modules");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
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

/** Inline Markdown links `[text](target)` with their line numbers, skipping fenced and inline code. */
export function markdownLinks(text: string): Link[] {
  const links: Link[] = [];
  let inFence = false;
  text.split("\n").forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const line = raw.replace(/`[^`]*`/g, "");
    for (const m of line.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      links.push({ target: m[1], line: i + 1 });
    }
  });
  return links;
}

/** True for links that point at a file in the repo (not a URL, mail address or in-page anchor). */
export function isLocalLink(target: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith("#");
}

/** Links in `file` (relative to `root`) that point at a file or folder that does not exist. */
export function brokenLinks(root: string, file: string): Link[] {
  const text = readFileSync(join(root, file), "utf8");
  return markdownLinks(text).filter((l) => {
    if (!isLocalLink(l.target)) return false;
    const path = decodeURIComponent(l.target.split("#")[0]);
    const abs = path.startsWith("/") ? join(root, path) : join(root, dirname(file), path);
    return !existsSync(abs);
  });
}

/** True when `path` exists and is a folder. */
export function isDir(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}
