// `just lock-check`: every lock file is tracked by git and matches its manifest, so builds can use it unchanged
// (ADR 0005, design 2b): each module's Cargo.lock, pnpm-lock.yaml, and flake.lock. It also checks the mod's
// earful.lock.json against the Earful release it names (ADR 0016, scripts/check/earful-lock.ts).
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import { checkEarfulLock } from "./earful-lock.ts";
import { cargoWorkspaces, pnpmProjects, reportTool, run, skipped } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

export interface LockResult {
  problems: ToolProblem[];
  notes: string[];
}

function checkCargo(root: string): ToolProblem[] {
  return cargoWorkspaces(root).flatMap((manifest) => {
    const lockFile = manifest.replace(/Cargo\.toml$/, "Cargo.lock");
    if (!existsSync(join(root, lockFile))) {
      return [{ file: lockFile, rule: "lock.cargo", message: "missing; run `cargo generate-lockfile` and commit it" }];
    }
    const r = run("cargo", ["metadata", "--locked", "--format-version", "1", "--manifest-path", join(root, manifest)], {
      cwd: join(root, dirname(manifest)),
    });
    if (r.status === 0) return [];
    return [{
      file: lockFile,
      rule: "lock.cargo",
      message: `out of date with ${manifest}; run a cargo build (or \`cargo update -w\`) and commit Cargo.lock`,
      output: r.output,
    }];
  });
}

function checkPnpm(root: string): ToolProblem[] {
  const { locks, withoutLock } = pnpmProjects(root);
  const problems: ToolProblem[] = withoutLock.map((f) => ({
    file: f,
    rule: "lock.pnpm",
    message: "has no pnpm-lock.yaml in its folder or above; run `pnpm install` there and commit the lock file",
  }));
  for (const lock of locks) {
    // --prefer-offline: the package metadata cache is used when it is there, and fetched when it is not (a fresh CI
    // runner before any `pnpm install`).
    const r = run("pnpm", ["install", "--frozen-lockfile", "--lockfile-only", "--prefer-offline", "--ignore-scripts"], {
      cwd: join(root, dirname(lock)),
    });
    if (r.status !== 0) {
      problems.push({ file: lock, rule: "lock.pnpm", message: "out of date with package.json; run `pnpm install` and commit it", output: r.output });
    }
  }
  return problems;
}

function checkFlake(root: string, problems: ToolProblem[], notes: string[]): void {
  if (!existsSync(join(root, "flake.nix"))) return;
  if (!existsSync(join(root, "flake.lock"))) {
    problems.push({ file: "flake.lock", rule: "lock.flake", message: "missing; run `nix flake lock` and commit it" });
    return;
  }
  const r = run("nix", ["flake", "metadata", "--no-update-lock-file", root], { cwd: root });
  if (r.status === 127) {
    // The manual setup has no Nix (CONTRIBUTING.md); in CI this fails.
    skipped(problems, notes, { file: "flake.lock", rule: "lock.flake", message: "nix not found, so flake.lock was not checked" });
  } else if (r.status !== 0) {
    problems.push({ file: "flake.lock", rule: "lock.flake", message: "out of date with flake.nix; run `nix flake lock` and commit it", output: r.output });
  }
}

/** Lock files that exist but git does not track, when `root` is the top of a git working tree. */
function checkTracked(root: string): ToolProblem[] {
  const top = run("git", ["rev-parse", "--show-toplevel"], { cwd: root });
  if (top.status !== 0 || resolve(top.stdout.trim()) !== resolve(root)) return [];
  const { locks } = pnpmProjects(root);
  const files = [
    ...cargoWorkspaces(root).map((m) => m.replace(/Cargo\.toml$/, "Cargo.lock")),
    ...locks,
    "flake.lock",
  ].filter((f) => existsSync(join(root, f)));
  if (files.length === 0) return [];
  const tracked = new Set(run("git", ["ls-files", "--", ...files], { cwd: root }).stdout.split("\n").filter(Boolean));
  return files
    .filter((f) => !tracked.has(f))
    .map((f) => ({ file: f, rule: "lock.untracked", message: "is not tracked by git; `git add` it and commit it" }));
}

/** Every lock-file problem under `root`. */
export function checkLock(root: string): LockResult {
  const notes: string[] = [];
  const problems = [...checkCargo(root), ...checkPnpm(root), ...checkTracked(root)];
  checkFlake(root, problems, notes);
  return { problems, notes };
}

if (import.meta.main) {
  const { problems, notes } = checkLock(repoRoot);
  const earful = await checkEarfulLock(repoRoot);
  reportTool("lock-check", [...problems, ...earful.problems], [...notes, ...earful.notes]);
}
