// `just fmt-check` and `just lint-check`, and the Rust part of `just suppress-check`: rustfmt and clippy over
// each module's Cargo workspace (ADR 0002: a tool's setting before a script). Every warning is an error.
import { dirname, join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import { cargoWorkspaces, reportTool, run } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

/**
 * The clippy lints behind suppress-check (design 2c): Rust code uses `#[expect(…, reason = "…")]`, never
 * `#[allow]`, and every `expect` has a reason.
 */
export const suppressionLints = ["-D", "clippy::allow_attributes", "-D", "clippy::allow_attributes_without_reason"];

/**
 * The workspaces of the named modules, or every one when none is named. A module's workspaces are its own and any
 * nested one, such as `modules/earful/fuzz`. A name that is not a Rust module throws, so a typo cannot pass by checking
 * nothing.
 */
export function workspacesOf(root: string, modules: string[]): string[] {
  const all = cargoWorkspaces(root);
  if (modules.length === 0) return all;
  return modules.flatMap((m) => {
    const manifest = `modules/${m}/Cargo.toml`;
    if (!all.includes(manifest)) throw new Error(`${m} is not a module with a Cargo.toml (${all.join(", ")})`);
    return all.filter((w) => w === manifest || w.startsWith(`modules/${m}/`));
  });
}

/** Runs `cargo <args>` for each workspace (of `modules`, or all) and returns one problem per workspace that fails. */
function eachWorkspace(root: string, rule: string, message: string, args: (manifest: string) => string[], modules: string[] = []): ToolProblem[] {
  return workspacesOf(root, modules).flatMap((manifest) => {
    // From the module's folder, so cargo reads that module's .cargo/config.toml.
    const r = run("cargo", args(join(root, manifest)), { cwd: join(root, dirname(manifest)) });
    return r.status === 0 ? [] : [{ file: manifest, rule, message, output: r.output }];
  });
}

/** fmt-check: `cargo fmt --check` in every workspace, or in the named modules' only. */
export function checkFmt(root: string, modules: string[] = []): ToolProblem[] {
  return eachWorkspace(root, "fmt.rustfmt", "not formatted; run `just fmt`", (m) => [
    "fmt",
    "--all",
    "--check",
    "--manifest-path",
    m,
  ], modules);
}

/** `just fmt`: rustfmt rewrites every workspace in place. */
export function formatAll(root: string): ToolProblem[] {
  return eachWorkspace(root, "fmt.rustfmt", "rustfmt failed", (m) => ["fmt", "--all", "--manifest-path", m]);
}

/** Arguments for `cargo clippy` over a whole workspace, every target and feature, with the lock file unchanged. */
function clippy(manifest: string, lints: string[]): string[] {
  return ["clippy", "--locked", "--quiet", "--workspace", "--all-targets", "--all-features", "--manifest-path", manifest, "--", ...lints];
}

/** lint-check: clippy with every warning an error (`-D warnings`), including the suppression lints. */
export function checkLint(root: string, modules: string[] = []): ToolProblem[] {
  return eachWorkspace(root, "lint.clippy", "clippy or the compiler found problems (above)", (m) =>
    clippy(m, ["-D", "warnings", ...suppressionLints]), modules,
  );
}

/** The Rust part of suppress-check: only the suppression lints, so it names exactly those lines. */
export function checkRustSuppressions(root: string): ToolProblem[] {
  return eachWorkspace(root, "suppress.rust", "a lint suppression must be #[expect(…, reason = \"…\")]", (m) =>
    clippy(m, ["-A", "warnings", ...suppressionLints]),
  );
}

if (import.meta.main) {
  const [which, ...modules] = process.argv.slice(2);
  if (which === "fmt") reportTool("fmt", formatAll(repoRoot));
  else if (which === "fmt-check") reportTool("fmt-check", checkFmt(repoRoot, modules));
  else if (which === "lint-check") reportTool("lint-check", checkLint(repoRoot, modules));
  else {
    console.error("usage: rust.ts fmt | fmt-check [module...] | lint-check [module...]");
    process.exitCode = 2;
  }
}
