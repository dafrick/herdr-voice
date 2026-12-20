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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { globMatches, listModules, repoRoot, toPosix } from "../lib/repo.ts";
import { cleanGitEnv, run } from "../lib/tools.ts";
import { changedFiles, ignoredBySelection } from "../journeys/select.ts";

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
 * full rather than on the changed files only.
 */
export const alwaysRun = [
  "lock-check", "spec-check", "adr-check", "docs-check", "module-check", "just-check", "secrets-check",
  "suppress-check", "timing-check",
];

/** The checks of a Rust module (a module with a Cargo.toml), for any of its files no earlier rule names. */
export function rustModuleSteps(module: string): string[] {
  // aws-lc-check reads the builds earful-test makes.
  const awsLc = module === "earful" ? ["aws-lc-check"] : [];
  return [`fmt-check ${module}`, `lint-check ${module}`, `${module}-test`, ...awsLc, "cli-check", "protocol-needs-check"];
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

/**
 * The rules. They add up: a path runs the steps of every rule whose glob matches it. Group 2 of the header.
 */
export const rules: Rule[] = [
  // Docs, plans and records: the text checks of `alwaysRun` cover them; a change log also feeds the release check.
  { globs: ["**/*.md", "docs/**", "openspec/**", "LICENSE", "modules/*/LICENSE", "**/CODEOWNERS", ".claude/**", ".agents/**"], steps: [] },
  { globs: ["modules/*/CHANGELOG.md"], steps: ["release-features-check"] },
  { globs: ["modules/herdr-voice/mod/**"], steps: [...modSteps, "release-features-check"] },
  // Earful's supply chain, notices and release settings.
  { globs: ["modules/*/supply-chain/**"], steps: ["vet-check"] },
  { globs: ["modules/earful/THIRD-PARTY-NOTICES", "modules/earful/about.toml"], steps: ["notices-check"] },
  { globs: ["modules/earful/tests/models/PATHS"], steps: ["actions-check"] },
  // Earful's protocol, then its TypeScript client.
  { globs: ["modules/earful/schema/**", "modules/earful/crates/earful-proto/**"], steps: (m) => [...rustModuleSteps(m), ...protocolSteps] },
  { globs: ["modules/earful/clients/**"], steps: ["earful-test", "client-check", "protocol-needs-check"] },
  // A Rust manifest: the module's checks, and the dependency checks, since it can add or change a crate or a feature.
  { globs: ["modules/*/Cargo.toml", "modules/*/crates/*/Cargo.toml"], steps: (m) => [...rustModuleSteps(m), "deps-check", "vet-check", "notices-check", "release-features-check"] },
  { globs: ["modules/earful/crates/earful/src/variant.rs"], steps: (m) => [...rustModuleSteps(m), "release-features-check"] },
];

/**
 * For a path no rule names, the first of these that matches (and for any other file of a Rust module, that
 * module's checks, `rustModuleSteps`). A script that a check runs or imports never gets here: it is in the full suite
 * (`checkScripts`).
 */
export const fallbacks: Rule[] = [
  { globs: ["modules/herdr-voice/**"], steps: modSteps },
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
 * `checkScripts` the scripts outside `scripts/check/` and `scripts/lib/` that a check runs or imports.
 */
export function stepsFor(path: string, rustModules: string[], checkScripts: Set<string> = new Set()): string[] | null {
  if (fullSuite.some((g) => globMatches(g, path)) || checkScripts.has(path)) return null;
  const module = moduleOf(path);
  const stepsOf = (r: Rule) => (typeof r.steps === "function" ? (module ? r.steps(module) : null) : r.steps);
  const matching = rules.filter((r) => r.globs.some((g) => globMatches(g, path)));
  if (matching.length) {
    const all = matching.map(stepsOf);
    return all.some((x) => x === null) ? null : [...new Set(all.flat() as string[])];
  }
  const fallback = fallbacks.find((r) => r.globs.some((g) => globMatches(g, path)));
  if (fallback) return stepsOf(fallback);
  if (module && rustModules.includes(module)) return rustModuleSteps(module);
  return null;
}

/** What `plan` needs besides the paths: the justfile's order, the Rust modules and the scripts the checks use. */
export interface Context {
  /** The order of `just check` with `test` expanded into its parts; a step not in it is left out. */
  order: string[];
  rustModules: string[];
  checkScripts: Set<string>;
}

/**
 * The plan for the changed paths. Module arguments of the same recipe are merged (`lint-check clerical earful`). No
 * changed path at all runs the full suite: quick-check never runs less because it found nothing.
 */
export function plan(paths: string[], ctx: Context): Plan {
  if (paths.length === 0) return { full: "no changed file was found", steps: [] };
  const asked = new Map<string, { args: Set<string>; because: string | null }>();
  const ask = (step: string, because: string | null) => {
    const [recipe, ...args] = step.split(" ");
    const entry = asked.get(recipe) ?? { args: new Set<string>(), because };
    for (const a of args) entry.args.add(a);
    asked.set(recipe, entry);
  };
  for (const s of alwaysRun) ask(s, null);
  for (const path of [...paths].sort()) {
    const steps = stepsFor(path, ctx.rustModules, ctx.checkScripts);
    if (steps === null) {
      const why = ctx.checkScripts.has(path)
        ? "a check runs or imports it"
        : fullSuite.some((g) => globMatches(g, path)) ? null : "no rule in scripts/check/quick.ts names it";
      return { full: `${path} changed${why ? `, and ${why}` : ""}`, steps: [] };
    }
    for (const s of steps) ask(s, path);
  }
  const steps = ctx.order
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
 * full suite otherwise. A path is code when it asks for more than the light checks, or when the journey selection
 * (`scripts/journeys/select.ts`) would run a journey for it, such as a module's demo GIF: the two mappings agree.
 */
export function prPlan(paths: string[], ctx: Context): Plan {
  const quick = plan(paths, ctx);
  if (quick.full) return quick;
  const light = (p: string) => (stepsFor(p, ctx.rustModules, ctx.checkScripts) ?? []).every((s) => lightSteps.has(s.split(" ")[0]));
  const code = [...paths].sort().find((p) => !light(p) || !ignoredBySelection(p));
  return code ? { full: `${code} is code`, steps: [] } : quick;
}

/** The plan as quick-check prints it before it runs anything. */
export function describePlan(p: Plan, changed: number): string {
  if (p.full) return `quick-check: the full just check runs (${p.full})`;
  const lines = p.steps.map((s) => `  ${s.step}${s.because ? ` (${s.because})` : ""}`);
  return `quick-check: ${changed} changed file${changed === 1 ? "" : "s"}; journeys and model tests run in CI\n${lines.join("\n")}`;
}

/** The checks CI runs that quick-check never does: they need a display and minutes per journey. */
export const ciOnly = new Set(["journey-check"]);

interface Dump {
  recipes: Record<string, { dependencies: { recipe: string }[]; body: unknown }>;
  assignments: Record<string, { value: unknown }>;
}

/** The justfile at `root`, as `just --dump` gives it. */
export function dumpJustfile(root: string, just = process.env.JUST_EXECUTABLE || "just"): Dump {
  const r = run(just, ["--justfile", join(root, "justfile"), "--dump", "--dump-format", "json"], { cwd: root });
  if (r.status !== 0) throw new Error(`quick-check: cannot read the justfile: ${r.output.trim()}`);
  return JSON.parse(r.stdout) as Dump;
}

/** The order `just check` runs its steps in, `test` replaced by its parts. */
export function checkOrder(dump: Dump): string[] {
  const steps = String(dump.assignments.check_steps?.value ?? "").split(/\s+/).filter(Boolean);
  const testParts = (dump.recipes.test?.dependencies ?? []).map((d) => d.recipe);
  return steps.flatMap((s) => (s === "test" ? testParts : [s]));
}

/**
 * The scripts outside `scripts/check/` and `scripts/lib/` that a check recipe runs. `checkScripts` follows their
 * imports; a test keeps this list equal to the `.ts` files the check recipes name.
 */
export const checkEntries = [
  "scripts/adr.ts", "scripts/notices.ts", "scripts/protocol-needs.ts", "scripts/dev.ts", "scripts/journeys/run.ts",
  "modules/herdr-voice/scripts/protocol.ts", "modules/earful/clients/ts/scripts/generate.ts",
];

/** The relative imports of a TypeScript file, as repo paths. */
export function importsOf(root: string, file: string): string[] {
  const text = readFileSync(join(root, file), "utf8");
  const found = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']+)["']/gm)].map((m) => m[1]);
  return found.map((spec) => toPosix(normalize(join(dirname(file), spec))));
}

/**
 * Every script outside `scripts/check/` and `scripts/lib/` that a check runs or imports, directly or through other
 * files: the check scripts (tests left out) and `checkEntries`, and everything they import. A change to one of them
 * runs the full suite, so a bug in, say, the journey selection quick-check itself relies on cannot pass by checking
 * less.
 */
export function checkScriptsIn(root: string): Set<string> {
  const checkDir = join(root, "scripts/check");
  const start = [
    ...readdirSync(checkDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => `scripts/check/${f}`),
    ...checkEntries,
  ];
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file) || !existsSync(join(root, file))) continue;
    seen.add(file);
    queue.push(...importsOf(root, file));
  }
  return new Set([...seen].filter((f) => !f.startsWith("scripts/check/") && !f.startsWith("scripts/lib/")));
}

/** The context for the repo at `root`. */
export function contextOf(root: string, just?: string): Context {
  return { order: checkOrder(dumpJustfile(root, just)), rustModules: rustModulesIn(root), checkScripts: checkScriptsIn(root) };
}

/** The modules with their own Cargo workspace. */
export const rustModulesIn = (root: string) => listModules(root).filter((m) => existsSync(join(root, "modules", m, "Cargo.toml")));

/** The paths changed since the merge base of HEAD with origin/main (working tree and untracked files included), or why not. */
export function changedPaths(root: string): { paths: string[] } | { error: string } {
  const r = changedFiles(root);
  return "error" in r ? r : { paths: r.files.map((f) => f.path) };
}

const zero = /^0+$/;

/** One line git gives the pre-push hook on stdin. */
export interface PushedRef {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

/** The pre-push hook's stdin: `<local ref> <local sha> <remote ref> <remote sha>` per line. */
export function parsePushed(stdin: string): PushedRef[] {
  return stdin.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    const [localRef, localSha, remoteRef, remoteSha] = l.split(/\s+/);
    return { localRef, localSha, remoteRef, remoteSha };
  });
}

function gitOut(root: string, args: string[]): string | null {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024 });
  return !r.error && r.status === 0 ? r.stdout : null;
}

/**
 * The paths a push changes (fast-checks design 2): each pushed commit against its merge base with origin/main and
 * against what the remote had (its old sha, when git has it), and the working tree's changes, since the checks run on the
 * working tree. A deleted ref adds nothing; `deletions` says that every ref was deleted, which needs no check. The
 * full suite runs (an error) for a tag, for a commit that is not HEAD, which the checks of the working tree would not
 * see, and when git cannot say what changed.
 */
export function pushedPaths(root: string, refs: PushedRef[]): { paths: string[] } | { deletions: true } | { error: string } {
  const live = refs.filter((r) => !zero.test(r.localSha));
  if (refs.length > 0 && live.length === 0) return { deletions: true };
  const head = gitOut(root, ["rev-parse", "HEAD"])?.trim();
  const paths = new Set<string>();
  for (const r of live) {
    if (r.localRef.startsWith("refs/tags/") || r.remoteRef.startsWith("refs/tags/")) return { error: `a tag is pushed (${r.remoteRef})` };
    if (r.localSha !== head) return { error: `${r.localRef} is not HEAD, and the checks run on the working tree` };
    // The whole branch against its merge base with origin/main, as CI sees it, so a change an earlier push brought is
    // checked again; and against what the remote had, for a branch that is not based on main.
    const known = !zero.test(r.remoteSha) && gitOut(root, ["cat-file", "-e", `${r.remoteSha}^{commit}`]) !== null;
    const mainBase = gitOut(root, ["merge-base", r.localSha, "origin/main"])?.trim();
    const bases = [...new Set([mainBase, known ? r.remoteSha : null].filter((b): b is string => !!b))];
    if (bases.length === 0) return { error: `git cannot find what ${r.remoteRef} had, or the merge base with origin/main` };
    for (const base of bases) {
      const diff = gitOut(root, ["diff", "--no-renames", "--name-only", "-z", base, r.localSha]);
      if (diff === null) return { error: `git diff ${base}..${r.localSha} failed` };
      for (const p of diff.split("\0").filter(Boolean)) paths.add(p);
    }
  }
  const tree = gitOut(root, ["diff", "--no-renames", "--name-only", "-z", "HEAD"]);
  const untracked = gitOut(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (tree === null || untracked === null) return { error: "git cannot list the working tree's changes" };
  for (const p of [...tree.split("\0"), ...untracked.split("\0")].filter(Boolean)) paths.add(p);
  return { paths: [...paths].sort() };
}

/** Runs one recipe through just, its output shown; true when it passed. */
function runStep(just: string, step: string): boolean {
  const r = spawnSync(just, ["--justfile", join(repoRoot, "justfile"), ...step.split(" ")], { cwd: repoRoot, stdio: "inherit" });
  return r.status === 0;
}

/**
 * The refs on stdin, read only with `--stdin`, which the pre-push hook passes along with them (lefthook's
 * `use_stdin`). Run by hand, quick-check never reads stdin, so a terminal or a pipe that never closes cannot block it.
 */
function readPushed(): PushedRef[] {
  if (!process.argv.includes("--stdin") || process.stdin.isTTY) return [];
  try {
    return parsePushed(readFileSync(0, "utf8"));
  } catch {
    return [];
  }
}

if (import.meta.main) {
  const just = process.env.JUST_EXECUTABLE || "just";
  const onlyPlan = process.argv.includes("--plan");
  const forPr = process.argv.includes("--pr");
  const pushed = forPr ? [] : readPushed();
  const changed = pushed.length ? pushedPaths(repoRoot, pushed) : changedPaths(repoRoot);
  if ("deletions" in changed) {
    console.log("quick-check: the push only deletes refs; nothing to check");
  } else {
    const p: Plan = "error" in changed
      ? { full: `${changed.error}, so it cannot tell what changed`, steps: [] }
      : (forPr ? prPlan : plan)(changed.paths, contextOf(repoRoot, just));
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
}
