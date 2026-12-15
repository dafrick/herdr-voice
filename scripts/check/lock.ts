// `just lock-check`: every lock file is committed and matches its manifest, so builds can use it unchanged
// (ADR 0005, design 2b): each module's Cargo.lock, pnpm-lock.yaml, and flake.lock.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoRoot, walkFiles } from "../lib/repo.ts";
import { cargoWorkspaces, reportTool, run } from "../lib/tools.ts";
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
  const lockDirs = new Set(walkFiles(root).filter((f) => f.endsWith("pnpm-lock.yaml")).map((f) => dirname(f)));
  const problems: ToolProblem[] = [];
  if (existsSync(join(root, "package.json")) && !lockDirs.has(".")) {
    problems.push({ file: "pnpm-lock.yaml", rule: "lock.pnpm", message: "missing; run `pnpm install` and commit it" });
  }
  for (const dir of [...lockDirs].sort()) {
    const r = run("pnpm", ["install", "--frozen-lockfile", "--lockfile-only", "--offline", "--ignore-scripts"], {
      cwd: join(root, dir),
    });
    if (r.status !== 0) {
      const file = dir === "." ? "pnpm-lock.yaml" : `${dir}/pnpm-lock.yaml`;
      problems.push({ file, rule: "lock.pnpm", message: "out of date with package.json; run `pnpm install` and commit it", output: r.output });
    }
  }
  return problems;
}

function checkFlake(root: string, notes: string[]): ToolProblem[] {
  if (!existsSync(join(root, "flake.nix"))) return [];
  if (!existsSync(join(root, "flake.lock"))) {
    return [{ file: "flake.lock", rule: "lock.flake", message: "missing; run `nix flake lock` and commit it" }];
  }
  const r = run("nix", ["flake", "metadata", "--no-update-lock-file", root], { cwd: root });
  if (r.status === 127) {
    // The manual setup has no Nix (CONTRIBUTING.md); CI and the dev shell always do.
    notes.push("lock-check: nix not found, flake.lock not checked");
    return [];
  }
  if (r.status === 0) return [];
  return [{ file: "flake.lock", rule: "lock.flake", message: "out of date with flake.nix; run `nix flake lock` and commit it", output: r.output }];
}

/** Every lock-file problem under `root`. */
export function checkLock(root: string): LockResult {
  const notes: string[] = [];
  const problems = [...checkCargo(root), ...checkPnpm(root), ...checkFlake(root, notes)];
  return { problems, notes };
}

if (import.meta.main) {
  const { problems, notes } = checkLock(repoRoot);
  reportTool("lock-check", problems, notes);
}
