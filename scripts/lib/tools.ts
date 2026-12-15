// Helpers for the checks that wrap an existing tool (cargo, cargo-deny, cargo-vet, gitleaks, pnpm): find what to
// run it on, run it, and report its failures by name (ADR 0002: the strongest tool first, scripts only around it).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatProblem, listModules } from "./repo.ts";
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
 * Runs `cmd` with an argument list (never a shell string, ADR 0005) and returns its status and combined output.
 * A missing program is reported as status 127 with a message that says which one.
 */
export function run(cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string> }): RunResult {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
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
 * The Cargo workspaces to check: each module whose `Cargo.toml` is a workspace root (`[workspace]`), as the
 * path of that manifest relative to `root`. Modules are found by listing, so a new module is checked with no
 * other change (ADR 0003).
 */
export function cargoWorkspaces(root: string): string[] {
  return listModules(root)
    .map((m) => `modules/${m}/Cargo.toml`)
    .filter((f) => existsSync(join(root, f)) && /^\[workspace\]/m.test(readFileSync(join(root, f), "utf8")));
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
