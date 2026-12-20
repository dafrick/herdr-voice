// `just mod-check`: `herdr-app check` on every module's `mod/` folder (add-repo-foundation design 1 and 3, task
// 3.2). It loads the mod, builds its description and renders it in a hidden window, headless: DISPLAY and
// WAYLAND_DISPLAY are unset, and HOME and the XDG folders point under the dev folder (design 2i), since herdr-app
// writes to $XDG_DATA_HOME/gpui-shell. It also writes gpui-kit.d.ts and jsconfig.json into the checked folder; the
// root .gitignore ignores them. Without herdr-app (macOS, the manual setup) it is a note locally and a failure in CI.
// `just mod-call-check` (`mod.ts calls`): TypeScript reads each mod with that jsconfig.json, and a call
// `this.<name>(…)` of a method its class does not have fails (review of #76: a rebase kept a call of a method another
// change had removed). The rest of TypeScript's findings stay out of it: the mod is not typed. It is its own step,
// in `just check` only: the release's pack runs mod-check, and needs no node_modules.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listModules, repoRoot } from "../lib/repo.ts";
import { devDir } from "../dev.ts";
import { reportTool, run, skipped } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

/** Every module's mod folder, relative to `root`. */
export function modFolders(root: string): string[] {
  return listModules(root)
    .map((m) => `modules/${m}/mod`)
    .filter((d) => existsSync(join(root, d)));
}

/** The environment herdr-app runs in: no display, and its home and XDG folders under `dev`/mod-check. */
export function checkEnv(dev: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const base = join(dev, "mod-check");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k !== "DISPLAY" && k !== "WAYLAND_DISPLAY") out[k] = v;
  }
  Object.assign(out, {
    HOME: join(base, "home"),
    XDG_CONFIG_HOME: join(base, "config"),
    XDG_DATA_HOME: join(base, "share"),
    XDG_STATE_HOME: join(base, "state"),
    XDG_CACHE_HOME: join(base, "cache"),
  });
  return out;
}

/** `herdr-app check` on every mod folder under `root`, with its runtime files under `dev`. */
export function checkMods(root: string, dev: string): { problems: ToolProblem[]; notes: string[] } {
  const problems: ToolProblem[] = [];
  const notes: string[] = [];
  const env = checkEnv(dev);
  for (const k of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) mkdirSync(env[k], { recursive: true });
  for (const dir of modFolders(root)) {
    const r = run("herdr-app", ["check", dir], { cwd: root, env, exactEnv: true });
    if (r.status === 127) {
      skipped(problems, notes, { file: dir, rule: "mod.herdr-app", message: "herdr-app not found (it is in the dev shell on Linux)" });
      continue;
    }
    if (r.status !== 0) {
      problems.push({ file: dir, rule: "mod.herdr-app-check", message: "herdr-app check failed (its output is above)", output: r.output });
    }
  }
  return { problems, notes };
}

/** A call on `this` of a method its class lacks, from TypeScript's output. */
export type MissingCall = { file: string; line: number; name: string; type: string };

/**
 * The calls `this.<name>(…)` (or `this.<name>?.(…)`) that TypeScript says `type` has no `name` for (TS2339), in
 * `output` (`tsc --pretty false`); `source(file)` gives a file's text, to tell a call on `this` from a field.
 */
export function missingThisCalls(output: string, source: (file: string) => string | undefined): MissingCall[] {
  const found: MissingCall[] = [];
  const re = /^(.+?)\((\d+),(\d+)\): error TS2339: Property '([^']+)' does not exist on type '([^']+)'\.$/;
  for (const l of output.split("\n")) {
    const m = re.exec(l.trim());
    if (!m) continue;
    const [, file, line, col, name, type] = m;
    const text = source(file)?.split("\n")[Number(line) - 1];
    if (text === undefined) continue;
    const at = Number(col) - 1;
    if (text.slice(at - 5, at) !== "this.") continue;
    if (!/^\s*(\?\.)?\(/.test(text.slice(at + name.length))) continue;
    found.push({ file, line: Number(line), name, type });
  }
  return found;
}

/** Every mod folder's calls on `this` of methods their class lacks, by TypeScript with the folder's jsconfig.json. */
export function checkThisCalls(root: string): { problems: ToolProblem[]; notes: string[] } {
  const problems: ToolProblem[] = [];
  const notes: string[] = [];
  const tsc = join(root, "node_modules/.bin/tsc");
  for (const dir of modFolders(root)) {
    const config = join(dir, "jsconfig.json");
    if (!existsSync(join(root, config))) {
      skipped(problems, notes, { file: dir, rule: "mod.this-call", message: "no jsconfig.json: run mod-check first" });
      continue;
    }
    if (!existsSync(tsc)) {
      skipped(problems, notes, { file: dir, rule: "mod.this-call", message: "TypeScript not installed (pnpm install)" });
      continue;
    }
    const r = run(tsc, ["-p", config, "--pretty", "false"], { cwd: root });
    for (const c of missingThisCalls(r.stdout || r.output, (f) => {
      try {
        return readFileSync(join(root, f), "utf8");
      } catch {
        return undefined;
      }
    })) {
      problems.push({ file: `${c.file}:${c.line}`, rule: "mod.this-call", message: `this.${c.name}() is called, but ${c.type} has no method ${c.name}` });
    }
  }
  return { problems, notes };
}

if (import.meta.main) {
  if (process.argv[2] === "calls") {
    const { problems, notes } = checkThisCalls(repoRoot);
    reportTool("mod-call-check", problems, notes);
  } else {
    const { problems, notes } = checkMods(repoRoot, devDir(repoRoot));
    reportTool("mod-check", problems, notes);
  }
}
