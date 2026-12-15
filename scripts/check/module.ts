// `just module-check`: no module's code or build files reach into another module's folder, except the paths
// that module lists under "Published interface" in its CONTRIBUTING.md; and the root justfile imports every
// module's justfile (ADR 0003, design 2f).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { listModules, report, repoRoot, repoRelative, walkFiles, walkSymlinks } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";

/** Documents are not code or build files; links in them are checked by docs-check. */
function isScanned(file: string): boolean {
  const name = file.split("/").pop() ?? "";
  return !name.endsWith(".md") && name !== "CODEOWNERS";
}

/** Paths, relative to the module, that a module publishes: backticked items under "## Published interface". */
export function publishedPaths(root: string, module: string): string[] {
  const file = join(root, "modules", module, "CONTRIBUTING.md");
  if (!existsSync(file)) return [];
  const section = readFileSync(file, "utf8").split(/^## /m).find((s) => s.startsWith("Published interface"));
  if (!section) return [];
  return [...section.matchAll(/^\s*[-*]\s+`([^`]+)`/gm)].map((m) => m[1]);
}

const pathChars = String.raw`[^\s'"\x60()<>,;{}\[\]]`;
const pathToken = new RegExp(
  String.raw`(?<![\w.-])((?:\.\.?\/)*\.\.\/${pathChars}*|(?<!\/)\/?modules\/[A-Za-z0-9._-]+(?:\/${pathChars}*)?)`,
  "g",
);

/** The repo path a token in `file` points at, or null when it points outside the repo. */
function resolveToken(root: string, file: string, token: string): string | null {
  if (token.startsWith(".")) return repoRelative(root, join(root, dirname(file)), token);
  return token.replace(/^\//, "");
}

/** Why `target` (a repo path) is off limits from `module`, or null when it is allowed. */
function reachIn(module: string, target: string | null, published: Map<string, string[]>): string | null {
  const hit = target?.match(/^modules\/([^/]+)(?:\/(.*))?$/);
  if (!hit) return null;
  const [, other, inner = ""] = hit;
  if (other === module || !published.has(other)) return null;
  const allowed = published.get(other) ?? [];
  const ok = allowed.some((p) => {
    const base = p.replace(/\/$/, "");
    return inner === base || inner.startsWith(`${base}/`);
  });
  if (ok) return null;
  return allowed.length
    ? `use only its published interface: ${allowed.map((p) => `modules/${other}/${p}`).join(", ")}`
    : `modules/${other} publishes nothing`;
}

/** Symbolic links in a module that point into another module's folder. */
function checkSymlinks(root: string, module: string, published: Map<string, string[]>): Problem[] {
  return walkSymlinks(root, `modules/${module}`).flatMap(({ link, target }) => {
    const why = reachIn(module, target, published);
    return why ? [{ file: link, rule: "module.reach-in", message: `symbolic link to ${target}; ${why}` }] : [];
  });
}

function checkFile(root: string, module: string, file: string, published: Map<string, string[]>): Problem[] {
  const text = readFileSync(join(root, file));
  if (text.includes(0)) return [];
  const problems: Problem[] = [];
  text.toString("utf8").split("\n").forEach((line, i) => {
    for (const m of line.matchAll(pathToken)) {
      const target = resolveToken(root, file, m[1]);
      const interfaceText = reachIn(module, target, published);
      if (!interfaceText) continue;
      problems.push({
        file,
        line: i + 1,
        rule: "module.reach-in",
        message: `reaches into ${target} (${m[1]}); ${interfaceText}`,
      });
    }
  });
  return problems;
}

function checkJustfileImports(root: string, modules: string[]): Problem[] {
  const rootJustfile = join(root, "justfile");
  const text = existsSync(rootJustfile) ? readFileSync(rootJustfile, "utf8") : "";
  return modules
    .filter((m) => existsSync(join(root, "modules", m, "justfile")))
    .filter((m) => !new RegExp(String.raw`^import\s+['"]modules/${m}/justfile['"]`, "m").test(text))
    .map((m) => ({
      file: "justfile",
      rule: "module.justfile-import",
      message: `the root justfile must have \`import 'modules/${m}/justfile'\``,
    }));
}

/** Every module-boundary problem under `root`. */
export function checkModules(root: string): Problem[] {
  const modules = listModules(root);
  const published = new Map(modules.map((m) => [m, publishedPaths(root, m)]));
  const problems = modules.flatMap((m) => [
    ...walkFiles(root, `modules/${m}`)
      .filter(isScanned)
      .flatMap((f) => checkFile(root, m, f, published)),
    ...checkSymlinks(root, m, published),
  ]);
  return [...problems, ...checkJustfileImports(root, modules)];
}

if (import.meta.main) report("module-check", checkModules(repoRoot));
