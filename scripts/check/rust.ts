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

/** Runs `cargo <args>` for each workspace and returns one problem per workspace that fails. */
function eachWorkspace(root: string, rule: string, message: string, args: (manifest: string) => string[]): ToolProblem[] {
  return cargoWorkspaces(root).flatMap((manifest) => {
    // From the module's folder, so cargo reads that module's .cargo/config.toml.
    const r = run("cargo", args(join(root, manifest)), { cwd: join(root, dirname(manifest)) });
    return r.status === 0 ? [] : [{ file: manifest, rule, message, output: r.output }];
  });
}

/** fmt-check: `cargo fmt --check` in every workspace. */
export function checkFmt(root: string): ToolProblem[] {
  return eachWorkspace(root, "fmt.rustfmt", "not formatted; run `just fmt`", (m) => [
    "fmt",
    "--all",
    "--check",
    "--manifest-path",
    m,
  ]);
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
export function checkLint(root: string): ToolProblem[] {
  return eachWorkspace(root, "lint.clippy", "clippy or the compiler found problems (above)", (m) =>
    clippy(m, ["-D", "warnings", ...suppressionLints]),
  );
}

/** The Rust part of suppress-check: only the suppression lints, so it names exactly those lines. */
export function checkRustSuppressions(root: string): ToolProblem[] {
  return eachWorkspace(root, "suppress.rust", "a lint suppression must be #[expect(…, reason = \"…\")]", (m) =>
    clippy(m, ["-A", "warnings", ...suppressionLints]),
  );
}

if (import.meta.main) {
  const which = process.argv[2];
  if (which === "fmt") reportTool("fmt", formatAll(repoRoot));
  else if (which === "fmt-check") reportTool("fmt-check", checkFmt(repoRoot));
  else if (which === "lint-check") reportTool("lint-check", checkLint(repoRoot));
  else {
    console.error("usage: rust.ts fmt|fmt-check|lint-check");
    process.exitCode = 2;
  }
}
