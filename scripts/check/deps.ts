// `just deps-check`: the dependency policy (ADR 0005, design 2b). cargo-deny with deny.toml over each module's
// Cargo workspace (advisories, licences, bans, sources), and pnpm audit over each pnpm lock file.
import { dirname, join } from "node:path";
import { repoRoot, walkFiles } from "../lib/repo.ts";
import { cargoWorkspaces, reportTool, run } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

export interface DepsOptions {
  /** Use the advisory database and crates already on disk (for tests). */
  offline?: boolean;
  /** The npm registry pnpm audit asks (for tests); pnpm's own setting otherwise. */
  registry?: string;
}

export interface DepsResult {
  problems: ToolProblem[];
  notes: string[];
}

function checkCargo(root: string, opts: DepsOptions): ToolProblem[] {
  return cargoWorkspaces(root).flatMap((manifest) => {
    const args = ["deny", "--manifest-path", join(root, manifest), "--workspace", "--config", join(root, "deny.toml")];
    args.push("--locked", ...(opts.offline ? ["--offline"] : []), "check", "--deny", "warnings");
    // From the module's folder, so cargo reads that module's .cargo/config.toml.
    const r = run("cargo", args, { cwd: join(root, dirname(manifest)) });
    if (r.status === 0) return [];
    return [{ file: manifest, rule: "deps.cargo-deny", message: "breaks the dependency policy in deny.toml (above)", output: r.output }];
  });
}

interface Audit {
  advisories?: Record<string, { module_name: string; title: string; severity: string; url: string; findings: { version: string }[] }>;
  error?: { code: string; message: string };
}

function checkPnpm(root: string, opts: DepsOptions, notes: string[]): ToolProblem[] {
  const locks = walkFiles(root).filter((f) => f === "pnpm-lock.yaml" || f.endsWith("/pnpm-lock.yaml"));
  if (locks.length === 0) {
    notes.push("deps-check: no pnpm-lock.yaml yet, pnpm audit skipped");
    return [];
  }
  return locks.flatMap((lock) => {
    const dir = join(root, lock, "..");
    const r = run("pnpm", ["audit", "--json", ...(opts.registry ? ["--registry", opts.registry] : [])], { cwd: dir });
    if (r.status === 0) return [];
    let audit: Audit;
    try {
      audit = JSON.parse(r.stdout) as Audit;
    } catch {
      return [{ file: lock, rule: "deps.pnpm-audit", message: "pnpm audit failed", output: r.output }];
    }
    const advisories = Object.values(audit.advisories ?? {});
    if (advisories.length === 0) {
      return [{ file: lock, rule: "deps.pnpm-audit", message: audit.error?.message ?? "pnpm audit failed", output: r.output }];
    }
    return advisories.map((a) => ({
      file: lock,
      rule: "deps.pnpm-audit",
      message: `${a.module_name} ${[...new Set(a.findings.map((f) => f.version))].join(", ")}: ${a.title} (${a.severity}, ${a.url})`,
    }));
  });
}

/** Every dependency-policy problem under `root`, and notes on what was skipped. */
export function checkDeps(root: string, opts: DepsOptions = {}): DepsResult {
  const notes: string[] = [];
  const problems = [...checkCargo(root, opts), ...checkPnpm(root, opts, notes)];
  return { problems, notes };
}

if (import.meta.main) {
  const { problems, notes } = checkDeps(repoRoot);
  reportTool("deps-check", problems, notes);
}
