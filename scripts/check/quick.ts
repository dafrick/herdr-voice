// `just quick-check`, the pre-push hook (fast-checks design 1): the checks the changed files can affect, and the
// full `just check` when it cannot tell. The mapping from paths to checks lives only here; `plan` is a pure
// function of the changed paths, so its rules are tested without git.
//
// Each changed file falls into the first group that matches:
//   1. the full suite: the environment, the check scripts, CI, the hooks, lock files and the security tools'
//      settings (`fullSuite`), and every path no rule below names (`plan` names it in the reason);
//   2. its rules: the checks of the module or area it is in (`rules`).
// The cheap repo-wide text checks (`alwaysRun`) run on every push. Journeys and model tests never run here: CI and
// the nightly jobs run them. Every step is a recipe of `just check` (`check_steps`, or a part of `test`), run in
// that order, and the first failure stops the run with its name. With `--pr` (`just pr-check`, CI on a pull request)
// any code change runs the full suite: only docs, plans and records take the quick plan.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { globMatches, listModules, repoRoot } from "../lib/repo.ts";
import { run } from "../lib/tools.ts";
import { changedFiles } from "../journeys/select.ts";

/** Paths whose change runs the full `just check`: what every check depends on, or what the mapping cannot judge. */
export const fullSuite = [
  // The commands, the environment and the toolchain.
  "justfile", "modules/*/justfile", "flake.nix", "flake.lock", "nix/**", "rust-toolchain.toml", ".cargo/**",
  "modules/*/.cargo/**", ".devcontainer/**", ".envrc",
  // The checks themselves, the libraries they share, CI and the hooks.
  "scripts/check/**", "scripts/lib/**", ".github/**", "lefthook.yml", "scripts/hook-env",
  // Lock files and the package manager's settings: every module's dependencies.
  "**/Cargo.lock", "**/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
  // The settings of the security tools (cargo-deny, gitleaks) and of git itself.
  "deny.toml", ".gitleaks.toml", ".gitignore", ".gitattributes",
];

/**
 * The cheap repo-wide checks every push runs, whatever changed. They read the whole tree in seconds, so they run in
 * full rather than on the changed files only. `timing-check` runs once `check_steps` has it.
 */
export const alwaysRun = [
  "lock-check", "spec-check", "adr-check", "docs-check", "module-check", "just-check", "secrets-check",
  "suppress-check", "timing-check",
];

/** The checks of a Rust module (a module with a Cargo.toml), for any of its files no earlier rule names. */
export function rustModuleSteps(module: string): string[] {
  return [`fmt-check ${module}`, `lint-check ${module}`, `${module}-test`, "cli-check", "protocol-needs-check"];
}

/** Earful's protocol: its schema, the code that writes it and every generated client. */
const protocolSteps = ["schema-check", "client-check", "compat-check", "protocol-needs-check", "mod-protocol-check"];

/** The mod (herdr-voice): its unit tests and herdr-app's checks of the mod folder. */
const modSteps = ["herdr-voice-test", "mod-protocol-check", "mod-check", "mod-call-check", "protocol-needs-check"];

/** The repo scripts outside `scripts/check/` and `scripts/lib/`. */
const scriptSteps = ["script-test", "script-type-check"];

/** One rule: the paths it covers and the steps they run (a function of the module, for `modules/<m>/` rules). */
export interface Rule {
  globs: string[];
  steps: string[] | ((module: string) => string[]);
}

/** The rules, in order; the first whose glob matches a path decides its steps. Group 2 of the header. */
export const rules: Rule[] = [
  // Docs, plans and records: the text checks of `alwaysRun` cover them; a change log also feeds the release check.
  { globs: ["modules/*/CHANGELOG.md"], steps: ["release-features-check"] },
  { globs: ["modules/herdr-voice/mod/**"], steps: [...modSteps, "release-features-check"] },
  { globs: ["**/*.md", "docs/**", "modules/*/docs/**", "openspec/**", "LICENSE", "modules/*/LICENSE", "**/CODEOWNERS", ".claude/**", ".agents/**"], steps: [] },
  // Earful's supply chain, notices and release settings.
  { globs: ["modules/*/supply-chain/**"], steps: ["vet-check"] },
  { globs: ["modules/earful/THIRD-PARTY-NOTICES", "modules/earful/about.toml"], steps: ["notices-check"] },
  { globs: ["modules/earful/tests/models/PATHS"], steps: ["actions-check"] },
  // Earful's protocol, then its TypeScript client.
  { globs: ["modules/earful/schema/**", "modules/earful/crates/earful-proto/**"], steps: (m) => [...rustModuleSteps(m), ...protocolSteps] },
  { globs: ["modules/earful/clients/**"], steps: ["earful-test", "client-check", "protocol-needs-check"] },
  // A Rust manifest: the module's checks, and the dependency checks, since it can add or change a crate.
  { globs: ["modules/*/Cargo.toml", "modules/*/crates/*/Cargo.toml"], steps: (m) => [...rustModuleSteps(m), "deps-check", "vet-check", "notices-check", "release-features-check"] },
  { globs: ["modules/earful/crates/earful/src/variant.rs"], steps: (m) => [...rustModuleSteps(m), "release-features-check"] },
  // The mod's other files: tests, scripts, journeys (journeys themselves run in CI).
  { globs: ["modules/herdr-voice/**"], steps: modSteps },
  // The repo scripts, and the checks some of them back.
  { globs: ["scripts/protocol-needs*.ts"], steps: [...scriptSteps, "protocol-needs-check"] },
  { globs: ["scripts/notices*.ts"], steps: [...scriptSteps, "notices-check"] },
  { globs: ["scripts/release*.ts"], steps: [...scriptSteps, "release-features-check"] },
  { globs: ["scripts/**"], steps: scriptSteps },
];

/** What a push runs: the full suite (and why), or the steps in order, each with the first path that asked for it. */
export interface Plan {
  full: string | null;
  steps: { step: string; because: string | null }[];
}

/** The module a path is in (`modules/<m>/...`), or null. */
const moduleOf = (path: string) => path.match(/^modules\/([^/]+)\//)?.[1] ?? null;

/**
 * The steps for one path, or null when it needs the full suite. `rustModules` are the modules with a Cargo.toml;
 * any of their files that no rule names runs that module's checks.
 */
export function stepsFor(path: string, rustModules: string[]): string[] | null {
  if (fullSuite.some((g) => globMatches(g, path))) return null;
  const module = moduleOf(path);
  const rule = rules.find((r) => r.globs.some((g) => globMatches(g, path)));
  if (rule) {
    if (typeof rule.steps !== "function") return rule.steps;
    return module ? rule.steps(module) : null;
  }
  if (module && rustModules.includes(module)) return rustModuleSteps(module);
  return null;
}

/**
 * The plan for the changed paths. `order` is the order of `just check` with `test` expanded into its parts; a step
 * whose recipe is not in it (`timing-check` before its change lands) is left out. Module arguments of the same
 * recipe are merged (`lint-check clerical earful`).
 */
export function plan(paths: string[], order: string[], rustModules: string[]): Plan {
  const asked = new Map<string, { args: Set<string>; because: string | null }>();
  const ask = (step: string, because: string | null) => {
    const [recipe, ...args] = step.split(" ");
    const entry = asked.get(recipe) ?? { args: new Set<string>(), because };
    for (const a of args) entry.args.add(a);
    asked.set(recipe, entry);
  };
  for (const s of alwaysRun) ask(s, null);
  for (const path of [...paths].sort()) {
    const steps = stepsFor(path, rustModules);
    if (steps === null) {
      const known = fullSuite.some((g) => globMatches(g, path));
      return { full: known ? `${path} changed` : `${path} changed, and no rule in scripts/check/quick.ts names it`, steps: [] };
    }
    for (const s of steps) ask(s, path);
  }
  const steps = order
    .filter((recipe) => asked.has(recipe))
    .map((recipe) => {
      const { args, because } = asked.get(recipe)!;
      return { step: [recipe, ...[...args].sort()].join(" "), because };
    });
  return { full: null, steps };
}

/**
 * Checks that read only a few files and start no build: a change that asks for nothing else is not code, so a pull
 * request with only such changes skips the tests and journeys in CI.
 */
export const lightSteps = new Set([...alwaysRun, "vet-check", "notices-check", "release-features-check", "actions-check"]);

/**
 * `just pr-check`, CI on a pull request (fast-checks design 3): the quick plan when no changed path is code, and the
 * full suite otherwise, or when nothing changed against origin/main (a wrong base must not pass by running less).
 */
export function prPlan(paths: string[], order: string[], rustModules: string[]): Plan {
  if (paths.length === 0) return { full: "no file changed against origin/main", steps: [] };
  const quick = plan(paths, order, rustModules);
  if (quick.full) return quick;
  const code = [...paths].sort().find((p) => !(stepsFor(p, rustModules) ?? []).every((s) => lightSteps.has(s.split(" ")[0])));
  return code ? { full: `${code} is code`, steps: [] } : quick;
}

/** The plan as quick-check prints it before it runs anything. */
export function describePlan(p: Plan, changed: number): string {
  if (p.full) return `quick-check: the full just check runs (${p.full})`;
  const lines = p.steps.map((s) => `  ${s.step}${s.because ? ` (${s.because})` : ""}`);
  return `quick-check: ${changed} changed file${changed === 1 ? "" : "s"}; journeys and model tests run in CI\n${lines.join("\n")}`;
}

interface Dump {
  recipes: Record<string, { dependencies: { recipe: string }[] }>;
  assignments: Record<string, { value: unknown }>;
}

/** The order `just check` runs its steps in, `test` replaced by its parts, read from the justfile at `root`. */
export function checkOrder(root: string, just = process.env.JUST_EXECUTABLE || "just"): string[] {
  const r = run(just, ["--justfile", join(root, "justfile"), "--dump", "--dump-format", "json"], { cwd: root });
  if (r.status !== 0) throw new Error(`quick-check: cannot read the justfile: ${r.output.trim()}`);
  const dump = JSON.parse(r.stdout) as Dump;
  const steps = String(dump.assignments.check_steps?.value ?? "").split(/\s+/).filter(Boolean);
  const testParts = (dump.recipes.test?.dependencies ?? []).map((d) => d.recipe);
  return steps.flatMap((s) => (s === "test" ? testParts : [s]));
}

/** The modules with their own Cargo workspace. */
export const rustModulesIn = (root: string) => listModules(root).filter((m) => existsSync(join(root, "modules", m, "Cargo.toml")));

/** The paths changed since the merge base with origin/main (working tree and untracked files included), or why not. */
export function changedPaths(root: string): { paths: string[] } | { error: string } {
  const r = changedFiles(root);
  return "error" in r ? r : { paths: r.files.map((f) => f.path) };
}

/** Runs one recipe through just, its output shown; true when it passed. */
function runStep(just: string, step: string): boolean {
  const r = spawnSync(just, ["--justfile", join(repoRoot, "justfile"), ...step.split(" ")], { cwd: repoRoot, stdio: "inherit" });
  return r.status === 0;
}

if (import.meta.main) {
  const just = process.env.JUST_EXECUTABLE || "just";
  const onlyPlan = process.argv.includes("--plan");
  const forPr = process.argv.includes("--pr");
  const changed = changedPaths(repoRoot);
  const p: Plan = "error" in changed
    ? { full: `${changed.error}, so it cannot tell what changed`, steps: [] }
    : (forPr ? prPlan : plan)(changed.paths, checkOrder(repoRoot, just), rustModulesIn(repoRoot));
  console.log(describePlan(p, "error" in changed ? 0 : changed.paths.length));
  if (!onlyPlan) {
    if (p.full) {
      process.exitCode = runStep(just, "check") ? 0 : 1;
    } else {
      for (const { step } of p.steps) {
        console.log(`==> ${step}`);
        if (!runStep(just, step)) {
          console.error(`quick-check failed: ${step}`);
          process.exitCode = 1;
          break;
        }
      }
      if (!process.exitCode) console.log("quick-check: all passed");
    }
  }
}
