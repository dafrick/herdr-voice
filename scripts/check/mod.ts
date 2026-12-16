// `just mod-check`: `herdr-app check` on every module's `mod/` folder (add-repo-foundation design 1 and 3, task
// 3.2). It loads the mod, builds its description and renders it in a hidden window, headless: DISPLAY and
// WAYLAND_DISPLAY are unset, and HOME and the XDG folders point under the dev folder (design 2i), since herdr-app
// writes to $XDG_DATA_HOME/gpui-shell. It also writes gpui-kit.d.ts and jsconfig.json into the checked folder; the
// root .gitignore ignores them. Without herdr-app (macOS, the manual setup) it is a note locally and a failure in CI.
import { existsSync, mkdirSync } from "node:fs";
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

if (import.meta.main) {
  const { problems, notes } = checkMods(repoRoot, devDir(repoRoot));
  reportTool("mod-check", problems, notes);
}
