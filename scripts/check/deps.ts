// `just deps-check`: the dependency policy (ADR 0005, design 2b). cargo-deny with deny.toml over each module's
// Cargo workspace (advisories, licences, bans, sources), and pnpm audit over each pnpm lock file.
import { dirname, join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import { cargoWorkspaces, pnpmProjects, reportTool, run } from "../lib/tools.ts";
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
  const { locks, withoutLock } = pnpmProjects(root);
  // A package.json without a lock file cannot be audited, so it fails here as in lock-check.
  const unaudited: ToolProblem[] = withoutLock.map((f) => ({
    file: f,
    rule: "deps.pnpm-audit",
    message: "has no pnpm-lock.yaml in its folder or above, so pnpm audit cannot check it",
  }));
  if (locks.length === 0 && withoutLock.length === 0) {
    // Nothing to audit: no package.json anywhere. Not a skipped step, so CI passes it too.
    notes.push("deps-check: no package.json yet, nothing for pnpm audit to check");
    return [];
  }
  return [...unaudited, ...locks.flatMap((lock): ToolProblem[] => {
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
  })];
}

/** The crates that bundle their own copy of ggml (ADR 0022): only the speech engine worker may depend on one. */
export const ggmlBundlers = ["transcribe-cpp-sys", "whisper-rs-sys", "llama-cpp-sys-2", "ggml-sys"];

/**
 * What is wrong with the service's dependencies, from `cargo tree -p earful -e normal,build --prefix none`: any crate
 * that bundles ggml (isolate-speech-engine design 1). The service process, which holds the token, the keyring and the
 * sinks, has no ggml, no transcribe.cpp and no Vulkan loader in it; `earful-transcribe` has them.
 */
export function serviceGgmlProblems(tree: string): string[] {
  const names = new Set(tree.split("\n").map((l) => l.trim().split(" ")[0]).filter(Boolean));
  return ggmlBundlers.filter((c) => names.has(c)).map((c) => `earful depends on ${c}, which bundles ggml: only earful-transcribe may`);
}

/** The service package's tree with every feature, in the Earful workspace; skipped where there is none. */
function checkServiceGgml(root: string, opts: DepsOptions): ToolProblem[] {
  const manifest = "modules/earful/Cargo.toml";
  if (!cargoWorkspaces(root).includes(manifest)) return [];
  const args = ["tree", "--locked", ...(opts.offline ? ["--offline"] : []), "--manifest-path", join(root, manifest)];
  args.push("-p", "earful", "--all-features", "-e", "normal,build", "--prefix", "none", "--target", "all");
  const r = run("cargo", args, { cwd: join(root, dirname(manifest)) });
  if (r.status !== 0) return [{ file: manifest, rule: "deps.service-ggml", message: "cargo tree -p earful failed", output: r.output }];
  return serviceGgmlProblems(r.stdout).map((message) => ({ file: manifest, rule: "deps.service-ggml", message }));
}

/** Every dependency-policy problem under `root`, and notes on what was skipped. */
export function checkDeps(root: string, opts: DepsOptions = {}): DepsResult {
  const notes: string[] = [];
  const problems = [...checkCargo(root, opts), ...checkServiceGgml(root, opts), ...checkPnpm(root, opts, notes)];
  return { problems, notes };
}

if (import.meta.main) {
  const { problems, notes } = checkDeps(repoRoot);
  reportTool("deps-check", problems, notes);
}
