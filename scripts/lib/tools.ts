// Helpers for the checks that wrap an existing tool (cargo, cargo-deny, cargo-vet, gitleaks, pnpm): find what to
// run it on, run it, and report its failures by name (ADR 0002: the strongest tool first, scripts only around it).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatProblem, listModules, walkFiles } from "./repo.ts";
import type { Problem } from "./repo.ts";

/** A problem found by a tool, with the tool's own output, which names the files and lines. */
export interface ToolProblem extends Problem {
  output?: string;
}

/** The result of running a command: its exit status and everything it printed. */
export interface RunResult {
  status: number;
  output: string;
  stdout: string;
}

/**
 * `process.env` without any GIT_* variable. Git exports GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_PARAMETERS and more to hooks,
 * and a user may export them; a child that inherits them works on that repository instead of the one in its own
 * folder. Everything that starts a program on a given folder (`run`, the fixtures) uses this (design 2c).
 */
export function cleanGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
}

/**
 * Runs `cmd` with an argument list (never a shell string, ADR 0005) and returns its status and combined output.
 * `env` is added to this process's environment without its GIT_* variables. A missing program is reported as status 127 with a message that says which one.
 */
export function run(cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string>; exactEnv?: boolean }): RunResult {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    // With `exactEnv`, the command gets only `env`, so variables left out of it are unset.
    env: opts.exactEnv ? opts.env : { ...cleanGitEnv(), ...opts.env },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) {
    const missing = (r.error as NodeJS.ErrnoException).code === "ENOENT";
    const output = missing ? `${cmd} not found; enter the dev shell (nix develop)` : String(r.error);
    return { status: 127, output, stdout: "" };
  }
  return { status: r.status ?? 1, output: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

/**
 * The Cargo roots to check: each module's `Cargo.toml`, and its fuzz targets' `fuzz/Cargo.toml` (a workspace of
 * their own, out of the module's release), as paths relative to `root`. There is no Cargo.toml at the repo root, so
 * cargo treats each module as its own workspace, whether or not it says `[workspace]`. Modules are found by listing,
 * so a new module is checked with no other change (ADR 0003).
 */
export function cargoWorkspaces(root: string): string[] {
  return listModules(root)
    .flatMap((m) => [`modules/${m}/Cargo.toml`, `modules/${m}/fuzz/Cargo.toml`])
    .filter((f) => existsSync(join(root, f)));
}

/** pnpm projects: every lock file, and every package.json with no `pnpm-lock.yaml` in its folder or above. */
export interface PnpmProjects {
  locks: string[];
  withoutLock: string[];
}

/** The pnpm lock files under `root` and the package.json files none of them covers (outside node_modules). */
export function pnpmProjects(root: string): PnpmProjects {
  const files = walkFiles(root);
  const base = (f: string) => f.split("/").pop();
  const locks = files.filter((f) => base(f) === "pnpm-lock.yaml");
  const lockDirs = new Set(locks.map((f) => dirname(f)));
  const covered = (dir: string): boolean => lockDirs.has(dir) || (dir !== "." && covered(dirname(dir)));
  const withoutLock = files.filter((f) => base(f) === "package.json" && !covered(dirname(f)));
  return { locks, withoutLock };
}

/**
 * A step that cannot run here, such as a tool the manual setup lacks. Locally it is a note; in CI (`CI` is set)
 * it is a problem, so nothing passes there without running (ADR 0002).
 */
export function skipped(problems: ToolProblem[], notes: string[], problem: ToolProblem): void {
  if (process.env.CI) problems.push(problem);
  else notes.push(`${problem.file}: ${problem.rule}: skipped locally: ${problem.message}`);
}

/** Prints each problem's tool output, then the problem lines, and sets the exit code; true when none. */
export function reportTool(check: string, problems: ToolProblem[], notes: string[] = []): boolean {
  for (const n of notes) console.log(n);
  for (const p of problems) {
    if (p.output) console.error(p.output.trimEnd());
  }
  for (const p of problems) console.error(formatProblem(p));
  if (problems.length > 0) {
    console.error(`${check}: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
    process.exitCode = 1;
    return false;
  }
  console.log(`${check}: ok`);
  return true;
}
