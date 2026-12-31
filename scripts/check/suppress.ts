// `just suppress-check`: every exception to a checked rule is an inline suppression with a reason (ADR 0002,
// design 2c). Rust is checked by clippy's allow_attributes lints; the other tools' markers, rustfmt's skip attribute and
// the exception lists in deny.toml by this script. It also keeps `unsafe` where ADR 0027 allows it: one block in the
// engine worker, and `#![forbid(unsafe_code)]` on every other library and binary root.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { repoRoot, walkFiles } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { cargoWorkspaces, reportTool, run } from "../lib/tools.ts";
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
    // zizmor's ignore comment in a workflow; zizmor itself reads no reason, so the reason follows `--`.
    name: "zizmor" + ": ignore[…]",
    pattern: new RegExp("zizmor" + String.raw`:\s*ignore\[[^\]]*\](.*)`),
    hasReason: (rest) => /--\s*\S/.test(restText(rest)),
    hint: "add the reason after `--`",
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
 * Rust source with comments and the contents of string, byte string, raw string and character literals blanked
 * out, newlines kept, so offsets and line numbers still match the source and a search finds only code.
 */
export function codeOnly(src: string): string {
  const out = src.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const ident = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
  const charLit = /'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^\\'\n])'/uy;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === "/" && src[i + 1] === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < src.length && depth > 0) {
        if (src[j] === "/" && src[j + 1] === "*") (depth++, (j += 2));
        else if (src[j] === "*" && src[j + 1] === "/") (depth--, (j += 2));
        else j++;
      }
      blank(i, j);
      i = j;
    } else if (c === "r" && /^#*"/.test(src.slice(i + 1, i + 300)) &&
      (!ident(src[i - 1]) || (/[bc]/.test(src[i - 1]) && !ident(src[i - 2])))) {
      const hashes = (src.slice(i + 1).match(/^#*/) ?? [""])[0];
      const close = `"${hashes}`;
      const start = i + 1 + hashes.length + 1;
      const end = src.indexOf(close, start);
      const stop = end < 0 ? src.length : end + close.length;
      blank(i, stop);
      i = stop;
    } else if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      blank(i, j + 1);
      i = j + 1;
    } else if (c === "'") {
      charLit.lastIndex = i;
      const m = charLit.exec(src);
      if (m) {
        blank(i, i + m[0].length);
        i += m[0].length;
      } else i++; // a lifetime or a label
    } else i++;
  }
  return out.join("");
}

/** The package whose library and binary targets may hold Earful's one `unsafe` block (ADR 0027). */
export const workerPackage = "earful-transcribe";
/** The one function in it that may hold that block. */
const allowedFunction = "close_inherited_descriptors";

/** Target kinds that are a library or a binary; `test`, `bench`, `example` and `custom-build` are left out. */
const shippedKinds = new Set(["lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro", "bin"]);

interface CargoTarget {
  kind: string[];
  src_path: string;
}
interface CargoDependency {
  name: string;
  kind: string | null;
  path?: string;
}
interface CargoPackage {
  name: string;
  manifest_path: string;
  targets: CargoTarget[];
  dependencies: CargoDependency[];
}

const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length;

/** The offset just past the bracket that closes the one at `open` (`[` or `{`), in code-only text. */
function closing(code: string, open: number): number {
  const [o, c] = code[open] === "{" ? ["{", "}"] : ["[", "]"];
  let depth = 0;
  for (let k = open; k < code.length; k++) {
    if (code[k] === o) depth++;
    else if (code[k] === c && --depth === 0) return k + 1;
  }
  return code.length;
}

/**
 * The inner attributes at the head of a root's code-only text: after an optional shebang, comments and doc comments,
 * before the first item. Only these apply to the whole crate.
 */
function headAttributes(code: string): string[] {
  let k = 0;
  if (code.startsWith("#!") && !/^#!\s*\[/.test(code)) k = code.includes("\n") ? code.indexOf("\n") : code.length;
  const out: string[] = [];
  for (;;) {
    const m = code.slice(k).match(/^\s*#!\s*\[/);
    if (!m) return out;
    const open = k + m[0].length - 1;
    k = closing(code, open);
    out.push(code.slice(open + 1, k - 1));
  }
}

/** True when the head of a root's code has `#![<level>(… unsafe_code …)]` for one of the levels. */
function hasCrateLevel(code: string, levels: string[]): boolean {
  const re = new RegExp(String.raw`^\s*(?:${levels.join("|")})\s*\(([^()]*)\)\s*$`);
  return headAttributes(code).some((a) => /\bunsafe_code\b/.test(re.exec(a)?.[1] ?? ""));
}

/**
 * The worker's files against ADR 0027: at most one `unsafe_code` suppression, an outer `#[expect]` on
 * `close_inherited_descriptors`, and the `unsafe` keyword only once, as that function's one block, with a `// SAFETY:`
 * comment above it.
 */
export function workerUnsafeProblems(file: string, src: string, state = { allowed: 0 }): Problem[] {
  const code = codeOnly(src);
  const problems: Problem[] = [];
  const add = (offset: number, message: string) =>
    problems.push({ file, line: lineAt(src, offset), rule: "suppress.unsafe", message });
  // The allowed function's body: where its one block may be.
  const bodies: [number, number][] = [];
  for (const m of code.matchAll(/#(!?)\s*\[/g)) {
    const open = m.index + m[0].length - 1;
    const end = closing(code, open);
    const inner = code.slice(open + 1, end - 1);
    if (!/\bunsafe_code\b/.test(inner) || !/\b(?:allow|expect|warn)\s*\(/.test(inner)) continue;
    if (m[1]) {
      add(m.index, `an unsafe_code suppression at crate or module level; ADR 0027 allows one, on ${allowedFunction} only`);
      continue;
    }
    // Past any other attributes, to the item this one is on.
    let k = end;
    for (;;) {
      const rest = code.slice(k).match(/^\s*#\s*\[/);
      if (!rest) break;
      k = closing(code, k + rest[0].length - 1);
    }
    const item = code.slice(k).match(/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:const|async|extern)\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (!item || item[1] !== allowedFunction) {
      add(m.index, `an unsafe_code suppression on something other than ${allowedFunction}; ADR 0027 allows it there only`);
      continue;
    }
    if (++state.allowed > 1) {
      add(m.index, "a second unsafe_code suppression; ADR 0027 allows one in the worker");
      continue;
    }
    if (!/^\s*expect\s*\(/.test(inner) || !/\breason\s*=/.test(inner)) {
      add(m.index, 'write the suppression as #[expect(unsafe_code, reason = "…")] (ADR 0002)');
    }
    const brace = code.indexOf("{", k + item[0].length);
    if (brace >= 0) bodies.push([brace, closing(code, brace)]);
  }
  const blocksIn = new Map<number, number>();
  for (const m of code.matchAll(/\bunsafe\b/g)) {
    const body = bodies.findIndex(([from, to]) => m.index > from && m.index < to);
    const n = body < 0 ? 0 : (blocksIn.get(body) ?? 0) + 1;
    if (body >= 0) blocksIn.set(body, n);
    if (body < 0 || n > 1 || !/^unsafe\s*\{/.test(code.slice(m.index))) {
      add(m.index, `\`unsafe\` outside ${allowedFunction}'s one block; ADR 0027 allows no other without a new record`);
    } else if (!/\/\/\s*SAFETY:/.test(src.slice(bodies[body][0], m.index))) {
      add(m.index, "the unsafe block needs a // SAFETY: comment above it saying why it is sound");
    }
  }
  return problems;
}

/** Target kinds whose code does not ship: integration tests, benches, examples and build scripts. */
const otherKinds = new Set(["test", "bench", "example", "custom-build"]);

/** The brace depth at `offset` in code-only text: 0 at the top level of a file. */
const depthAt = (code: string, offset: number) => {
  let depth = 0;
  for (let k = 0; k < offset; k++) depth += code[k] === "{" ? 1 : code[k] === "}" ? -1 : 0;
  return depth;
};

/** Spans of `#[doc = include_str!("….md")]` and `#![doc = …]` attributes: Markdown read as docs, never as code. */
function docIncludes(src: string, code: string): [number, number][] {
  const re = /#!?\s*\[\s*doc\s*=\s*include_str!\s*\(\s*"[^"\\]*\.md"\s*\)\s*\]/g;
  return [...src.matchAll(re)].filter((m) => code[m.index] === "#").map((m) => [m.index, m.index + m[0].length]);
}

/** What reading one source file found: its problems, and the files its `#[path]` modules name (relative to root). */
interface FileScan {
  problems: Problem[];
  pathModules: string[];
}

/**
 * The rules for one library or binary source file. Everywhere: no `include!` or the name `include` (it could bring in
 * a file the check does not read, such as a build script's output), and a `#[path]` module, alone or in `cfg_attr`,
 * only at the top level of a file, naming a file with no out-of-line modules of its own; the check then reads that
 * file too. In the worker, also no `#[path]`,
 * no `include_str!` or `include_bytes!` but Markdown docs, and no `macro_rules!`, which could repeat the one block.
 * Outside the worker, no `unsafe` at all: `forbid` does not reach code another crate's macro expands.
 */
function sourceProblems(root: string, file: string, src: string, isWorker: boolean, state: { allowed: number }): FileScan {
  const code = codeOnly(src);
  const problems: Problem[] = [];
  const pathModules: string[] = [];
  const add = (offset: number, message: string) => problems.push({ file, line: lineAt(src, offset), rule: "suppress.unsafe", message });
  // The identifier, not only `include!`: `use core::include as inc;` would rename the macro.
  for (const m of code.matchAll(/\binclude\b/g)) {
    add(m.index, "include! (or the name include) in library or binary code; write the code in its own module files, which the check reads (ADR 0027)");
  }
  if (isWorker) {
    const docs = docIncludes(src, code);
    for (const m of code.matchAll(/\binclude_(?:str|bytes)\s*!/g)) {
      if (!docs.some(([from, to]) => m.index > from && m.index < to)) {
        add(m.index, "include_str! or include_bytes! in the worker; only #![doc = include_str!(\"….md\")] is allowed (ADR 0027)");
      }
    }
    for (const m of code.matchAll(/\bmacro_rules\s*!/g)) add(m.index, "macro_rules! in the worker; a macro could repeat the one unsafe block (ADR 0027)");
  }
  for (const m of code.matchAll(/#\s*\[/g)) {
    const end = closing(code, m.index + m[0].length - 1);
    // A path attribute, alone or inside `cfg_attr(…)`.
    const inner = code.slice(m.index + m[0].length, end - 1);
    if (!/^\s*path\s*=/.test(inner) && !(/^\s*cfg_attr\s*\(/.test(inner) && /\bpath\s*=/.test(inner))) continue;
    if (isWorker) {
      add(m.index, "a #[path] attribute in the worker; keep its modules in the files the check reads (ADR 0027)");
      continue;
    }
    const targets = [...src.slice(m.index, end).matchAll(/\bpath\s*=\s*"([^"\\]+)"/g)].map((t) => t[1]);
    const target = targets.length === 1 ? targets[0] : undefined;
    let k = end;
    for (;;) {
      const rest = code.slice(k).match(/^\s*#\s*\[/);
      if (!rest) break;
      k = closing(code, k + rest[0].length - 1);
    }
    const item = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;/.test(code.slice(k));
    const resolved = target ? join(dirname(file), target) : "";
    if (!target || !item || depthAt(code, m.index) > 0 || !existsSync(join(root, resolved))) {
      add(m.index, "a #[path] attribute the check cannot follow: use it only at a file's top level, on `mod name;`, naming a file that exists");
    } else pathModules.push(resolved);
  }
  if (isWorker) problems.push(...workerUnsafeProblems(file, src, state));
  else {
    for (const m of code.matchAll(/\bunsafe\b/g)) {
      add(m.index, `\`unsafe\` outside the worker; ADR 0027 allows one block, in ${workerPackage}, and forbid does not reach code another crate's macro expands`);
    }
  }
  return { problems, pathModules };
}

/** `path` entries of a workspace manifest's `[patch.…]` tables, relative to `root`. */
function patchPaths(root: string, manifest: string): string[] {
  let inPatch = false;
  const out: string[] = [];
  for (const line of readFileSync(join(root, manifest), "utf8").split("\n")) {
    const header = line.match(/^\s*\[+\s*([^\]]+?)\s*\]/);
    if (header) inPatch = /^patch(?:\.|$)/.test(header[1]);
    if (!inPatch) continue;
    for (const m of line.matchAll(/\bpath\s*=\s*"([^"]+)"/g)) out.push(join(dirname(manifest), m[1]));
  }
  return out;
}

/**
 * ADR 0027 over every module's Cargo workspace (not the fuzz workspaces), from `cargo metadata`. Its threat model
 * (design 2): it catches `unsafe` code added by mistake or without review, not a determined author.
 * - Every library and binary root (the targets cargo lists, wherever their files are) starts with
 *   `#![forbid(unsafe_code)]`, the worker's with `deny`.
 * - It reads each root, every `.rs` file under the root's folder (other targets' roots there too) but the folders of
 *   integration tests, benches, examples and build scripts when no library or binary root is in them, and the files
 *   `#[path]` modules name. A symlink or another member's folder there fails, and so does a path dependency or
 *   `[patch]` path that is not a member, so nothing escapes the read.
 * - In what it reads: the rules of `sourceProblems`, and the worker's one block (`workerUnsafeProblems`).
 * - The worker has no build script and depends on no workspace proc-macro package, through any of its own
 *   dependencies or other members' normal ones. A third-party proc macro could still emit `unsafe`; audits cover those.
 */
export function checkUnsafe(root: string): ToolProblem[] {
  const real = realpathSync(root);
  const problems: ToolProblem[] = [];
  const problem = (file: string, message: string) => problems.push({ file, rule: "suppress.unsafe", message });
  for (const manifest of cargoWorkspaces(root).filter((m) => !m.endsWith("/fuzz/Cargo.toml"))) {
    const r = run("cargo", ["metadata", "--no-deps", "--offline", "--format-version", "1", "--manifest-path", join(real, manifest)], {
      cwd: join(real, dirname(manifest)),
    });
    if (r.status !== 0) {
      problems.push({ file: manifest, rule: "suppress.unsafe", message: "cargo metadata failed", output: r.output });
      continue;
    }
    const packages = (JSON.parse(r.stdout) as { packages: CargoPackage[] }).packages;
    const rel = (abs: string) => relative(real, realpathSync(abs));
    const dirOf = (p: CargoPackage) => dirname(rel(p.manifest_path));
    const memberDirs = new Set(packages.map(dirOf));
    const byName = new Map(packages.map((p) => [p.name, p]));
    for (const path of patchPaths(root, manifest)) {
      if (!memberDirs.has(path)) problem(manifest, `[patch] path ${path} is not a member of the workspace, so the check cannot read it; make it a member`);
    }
    for (const pkg of packages) {
      const isWorker = pkg.name === workerPackage;
      const pkgManifest = rel(pkg.manifest_path);
      const pkgDir = dirOf(pkg);
      for (const dep of pkg.dependencies) {
        if (dep.path && !memberDirs.has(rel(dep.path))) {
          problem(pkgManifest, `path dependency ${dep.name} is not a member of the workspace, so the check cannot read it; make it a member`);
        }
      }
      const shipped = pkg.targets.filter((t) => t.kind.some((k) => shippedKinds.has(k))).map((t) => rel(t.src_path));
      const other = pkg.targets.filter((t) => t.kind.some((k) => otherKinds.has(k))).map((t) => rel(t.src_path));
      for (const file of shipped) {
        const code = codeOnly(readFileSync(join(root, file), "utf8"));
        if (isWorker ? !hasCrateLevel(code, ["deny", "forbid"]) : !hasCrateLevel(code, ["forbid"])) {
          problem(file, isWorker
            ? "the worker's library and binary roots must start with #![deny(unsafe_code)] (ADR 0027)"
            : "a library or binary root must start with #![forbid(unsafe_code)] (ADR 0005, ADR 0027)");
        }
      }
      if (isWorker) {
        for (const file of other.filter((f) => pkg.targets.some((t) => t.kind.includes("custom-build") && rel(t.src_path) === f))) {
          problem(file, "a build script in the worker; it needs none yet, and its output could add code the check does not read (ADR 0027)");
        }
        if (existsSync(join(root, pkgDir, "build.rs")) && !other.includes(join(pkgDir, "build.rs"))) {
          problem(join(pkgDir, "build.rs"), "a build script in the worker; it needs none yet (ADR 0027)");
        }
      }
      // What to read: each shipped root, and the files under its folder.
      const under = (dir: string, d: string) => d === dir || d.startsWith(`${dir}/`);
      const shippedDirs = shipped.map(dirname);
      const skipDirs = new Set(other.map(dirname).filter((d) => !shippedDirs.some((s) => under(d, s))));
      const files = new Set<string>(shipped);
      const links = new Set<string>();
      const nested = new Set<string>();
      const walk = (dir: string) => {
        for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
          const path = `${dir}/${e.name}`;
          if (e.isSymbolicLink()) links.add(path);
          // Every .rs file, other targets' roots too: the library can also compile one as a module.
          else if (e.isFile() && e.name.endsWith(".rs")) files.add(path);
          else if (e.isDirectory() && memberDirs.has(path) && path !== pkgDir) {
            nested.add(path);
          } else if (e.isDirectory() && e.name !== "target" && !skipDirs.has(path)) walk(path);
        }
      };
      for (const dir of new Set(shippedDirs)) walk(dir);
      for (const dir of nested) {
        problem(dir, "a workspace member inside another package's source folder, whose modules could live in it unread; move it out (ADR 0027)");
      }
      for (const link of links) problem(link, "a symlink in a package's code; the check reads only real files, so copy it in (ADR 0027)");
      const state = { allowed: 0 };
      const queue = [...files].sort();
      const read = new Set<string>();
      while (queue.length > 0) {
        const file = queue.shift()!;
        if (read.has(file)) continue;
        read.add(file);
        if (lstatSync(join(root, file)).isSymbolicLink()) {
          problem(file, "a #[path] module that is a symlink; the check reads only real files (ADR 0027)");
          continue;
        }
        const src = readFileSync(join(root, file), "utf8");
        const scan = sourceProblems(root, file, src, isWorker, state);
        problems.push(...scan.problems);
        for (const target of scan.pathModules) {
          if (/\bmod\s+[A-Za-z_][A-Za-z0-9_]*\s*;/.test(codeOnly(readFileSync(join(root, target), "utf8")))) {
            problem(target, "a #[path] module with out-of-line modules of its own, which the check does not follow; make them inline");
          }
          queue.push(target);
        }
      }
      if (!isWorker) continue;
      // The members the worker's code links: any of its own dependencies (dev ones reach its unit tests), then the
      // normal dependencies of those members.
      const seen = new Set<string>();
      const next: [CargoPackage, boolean][] = [[pkg, true]];
      while (next.length > 0) {
        const [from, own] = next.pop()!;
        for (const dep of from.dependencies.filter((d) => own ? d.kind !== "build" : d.kind === null)) {
          const member = byName.get(dep.name);
          if (!member || seen.has(member.name)) continue;
          seen.add(member.name);
          next.push([member, false]);
          if (member.targets.some((t) => t.kind.includes("proc-macro"))) {
            problem(pkgManifest, `the worker depends on the proc-macro package ${member.name}; a proc macro could emit unsafe code the check cannot see (ADR 0027)`);
          }
        }
      }
    }
  }
  return problems;
}

/**
 * Every suppression without a reason: clippy's lints over each Rust workspace, then the other markers and ADR 0027's
 * `unsafe` rules. Without `rust` (`--markers-only`, quick-check's text checks) clippy is left out: lint-check runs the
 * same lints. The `unsafe` rules need no build, so they run either way.
 */
export function checkSuppressions(root: string, { rust = true }: { rust?: boolean } = {}): ToolProblem[] {
  return [...(rust ? checkRustSuppressions(root) : []), ...checkMarkers(root), ...checkDenyFiles(root), ...checkUnsafe(root)];
}

if (import.meta.main) {
  reportTool("suppress-check", checkSuppressions(repoRoot, { rust: !process.argv.includes("--markers-only") }));
}
