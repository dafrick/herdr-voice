// `just quick-check`, the pre-push hook (fast-checks design 1): the checks the changed files can affect, and every
// local check when it cannot tell. The mapping from paths to checks lives only here; `plan` is a pure function of the
// changed paths and a `Context` read from the repo, so its rules are tested without git.
//
// Each changed file falls into the first group that matches:
//   1. every local check: the environment, lock files, the hooks, the security tools' settings (`fullSuite`), the
//      scripts quick-check itself runs on, a justfile change it cannot read, and every path no rule names;
//   2. the justfile: `just-check`, the checks that read the justfile, and the checks the changed recipes are, call
//      or are called by (`justfileSteps`); a change to `check`, `quick-check`, a setting or a variable is group 1;
//   3. its rules (`rules`, `fallbacks`), plus, for a script or a file a script reads, the checks that run or import
//      it, directly or through other files (`usedBy`), and for `.github/`, the checks that read it.
// The cheap repo-wide text checks (`alwaysRun`) run on every push. Journeys and model tests never run here, not even
// for group 1: CI runs them. Every step is a recipe of `just check` (`check_steps`, or a part of `test`), run in that
// order, and the first failure stops the run with its name. With `--pr` (`just pr-check`, CI on a pull request) any
// code change runs every check but the journeys: only docs, plans and records take the quick plan. With `--all`
// (`just ci-check`, CI on main) every check but the journeys runs. CI runs the journeys in their own jobs, sharded.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { globMatches, listModules, repoRoot, toPosix } from "../lib/repo.ts";
import { cleanGitEnv, run } from "../lib/tools.ts";
import { changedFiles, ignoredBySelection } from "../journeys/select.ts";

/** Paths whose change runs every local check: what every check depends on, or what the mapping cannot judge. */
export const fullSuite = [
  // The environment and the toolchain.
  "flake.nix", "flake.lock", "nix/**", "rust-toolchain.toml", ".cargo/**", "modules/*/.cargo/**", ".devcontainer/**",
  ".envrc",
  // The hooks that run quick-check.
  "lefthook.yml", "scripts/hook-env",
  // Lock files and the package manager's settings: every module's dependencies.
  "**/Cargo.lock", "**/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
  // The settings of the security tools (cargo-deny, gitleaks) and of git itself.
  "deny.toml", ".gitleaks.toml", ".gitignore", ".gitattributes",
];

/** The justfiles: the root one and the modules' it imports. */
export const justfiles = ["justfile", "modules/*/justfile"];

/** The recipes whose change runs every local check: they decide what the checks are and how they run. */
export const fullRecipes = new Set(["check", "quick-check"]);

/**
 * The cheap repo-wide checks every push runs, whatever changed. They read the whole tree in seconds, so they run in
 * full rather than on the changed files only.
 */
export const alwaysRun = [
  "lock-check", "spec-check", "adr-check", "docs-check", "module-check", "just-check", "secrets-check",
  // Without clippy, which needs a build: lint-check runs the same lints for every changed Rust module.
  "suppress-check --markers-only", "timing-check",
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
  // The herdr.dev/mods folder: a copy of a published release, which CI's gallery job checks (add-mod-gallery).
  { globs: ["gallery/**"], steps: [] },
  { globs: ["modules/herdr-voice/mod/**"], steps: [...modSteps, "release-features-check"] },
  // The mod release's installer template: its check, its tests, and the release's tests that read it.
  { globs: ["modules/herdr-voice/install.sh"], steps: ["installer-check", "herdr-voice-test", "script-test"] },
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
 * module's checks, `rustModuleSteps`). The checks that use a script are added to these (`usedBy`).
 */
export const fallbacks: Rule[] = [
  { globs: ["modules/herdr-voice/**"], steps: modSteps },
  { globs: ["scripts/**"], steps: scriptSteps },
];

/** What a push runs: every check (and why), or the steps in order, each with the first path that asked for it. */
export interface Plan {
  full: string | null;
  steps: { step: string; because: string | null }[];
}

/** The module a path is in (`modules/<m>/...`), or null. */
const moduleOf = (path: string) => path.match(/^modules\/([^/]+)\//)?.[1] ?? null;

/** What a justfile change asks for (`justfileSteps`): the steps of the recipes it changes, or why it needs every check. */
export type JustfileChange = { steps: string[] } | { full: string };

/** What `plan` needs besides the paths, read from the repo by `contextOf`. */
export interface Context {
  /** The order of `just check` with `test` expanded into its parts; a step not in it is left out. */
  order: string[];
  /** The modules with a Cargo.toml. */
  rustModules: string[];
  /** For each script, or file a script names, the check steps that run or import it, directly or through other files. */
  usedBy: Map<string, string[]>;
  /** The scripts quick-check itself runs on: a bug in one could make it check less, so a change runs every check. */
  selfScripts: Set<string>;
  /** The check steps whose recipe or scripts read the justfile, and `.github/`. */
  justfileReaders: string[];
  githubReaders: string[];
  /** The justfile change since the pushed bases; absent when nobody read it, which runs every check. */
  justfile?: JustfileChange;
}

/** The steps for one path, or why it needs every check (`why` null: the path itself says enough). */
function classify(path: string, ctx: Context): { steps: string[] } | { why: string | null } {
  if (fullSuite.some((g) => globMatches(g, path))) return { why: null };
  if (ctx.selfScripts.has(path)) return { why: "quick-check itself runs on it" };
  if (justfiles.some((g) => globMatches(g, path))) {
    if (!ctx.justfile) return { why: null };
    if ("full" in ctx.justfile) return { why: ctx.justfile.full };
    return { steps: [...new Set(["just-check", ...ctx.justfileReaders, ...ctx.justfile.steps])] };
  }
  if (path.startsWith(".github/")) return { steps: [...new Set([...ctx.githubReaders, "actions-check"])] };
  const module = moduleOf(path);
  const stepsOf = (r: Rule) => (typeof r.steps === "function" ? (module ? r.steps(module) : null) : r.steps);
  const matching = rules.filter((r) => r.globs.some((g) => globMatches(g, path)));
  let base: (string[] | null)[];
  if (matching.length) {
    base = matching.map(stepsOf);
  } else {
    const fallback = fallbacks.find((r) => r.globs.some((g) => globMatches(g, path)));
    base = [fallback ? stepsOf(fallback) : module && ctx.rustModules.includes(module) ? rustModuleSteps(module) : null];
  }
  if (base.some((x) => x === null)) return { why: "no rule in scripts/check/quick.ts names it" };
  return { steps: [...new Set([...(base.flat() as string[]), ...(ctx.usedBy.get(path) ?? [])])] };
}

/** The steps for one path, or null when it needs every check. */
export function stepsFor(path: string, ctx: Context): string[] | null {
  const c = classify(path, ctx);
  return "steps" in c ? c.steps : null;
}

/** Every local check: `just check` without the journeys, which only CI runs. */
export function localSteps(order: string[]): Plan["steps"] {
  return order.filter((s) => !ciOnly.has(s)).map((step) => ({ step, because: null }));
}

/**
 * The plan for the changed paths. Module arguments of the same recipe are merged (`lint-check clerical earful`), and
 * a recipe asked for without arguments runs for every module. No changed path at all runs every check: quick-check
 * never runs less because it found nothing.
 */
export function plan(paths: string[], ctx: Context): Plan {
  if (paths.length === 0) return { full: "no changed file was found", steps: [] };
  const asked = new Map<string, { args: Set<string>; bare: boolean; because: string | null }>();
  const ask = (step: string, because: string | null) => {
    const [recipe, ...args] = step.split(" ");
    const entry = asked.get(recipe) ?? { args: new Set<string>(), bare: false, because };
    for (const a of args) entry.args.add(a);
    if (args.length === 0) entry.bare = true;
    asked.set(recipe, entry);
  };
  for (const s of alwaysRun) ask(s, null);
  for (const path of [...paths].sort()) {
    const c = classify(path, ctx);
    if ("why" in c) return { full: `${path} changed${c.why ? `, and ${c.why}` : ""}`, steps: [] };
    for (const s of c.steps) ask(s, path);
  }
  const steps = ctx.order
    .filter((recipe) => asked.has(recipe) && !ciOnly.has(recipe))
    .map((recipe) => {
      const { args, bare, because } = asked.get(recipe)!;
      return { step: bare ? recipe : [recipe, ...[...args].sort()].join(" "), because };
    });
  return { full: null, steps };
}

/**
 * Checks that read only a few files and start no build: a change that asks for nothing else is not code, so a pull
 * request with only such changes skips the tests and journeys in CI.
 */
export const lightSteps = new Set([...alwaysRun.map((s) => s.split(" ")[0]), "vet-check", "notices-check", "release-features-check", "actions-check"]);

/** Paths whose change runs the full `just check` in CI, though quick-check maps them: what the checks themselves are. */
export const ciFullSuite = [...justfiles, "scripts/check/**", "scripts/lib/**", ".github/**"];

/**
 * `just pr-check`, CI on a pull request (fast-checks design 3): the quick plan when no changed path is code, and the
 * full suite otherwise. A path is code when it asks for more than the light checks, or when the journey selection
 * (`scripts/journeys/select.ts`) would run a journey for it, such as a module's demo GIF: the two mappings agree.
 */
export function prPlan(paths: string[], ctx: Context): Plan {
  const quick = plan(paths, ctx);
  if (quick.full) return quick;
  const light = (p: string) => (stepsFor(p, ctx) ?? []).every((s) => lightSteps.has(s.split(" ")[0]));
  const always = [...paths].sort().find((p) => ciFullSuite.some((g) => globMatches(g, p)));
  if (always) return { full: `${always} changed`, steps: [] };
  const code = [...paths].sort().find((p) => !light(p) || !ignoredBySelection(p));
  return code ? { full: `${code} is code`, steps: [] } : quick;
}

/** The plan as quick-check prints it before it runs anything. */
export function describePlan(p: Plan, changed: number, pr = false): string {
  if (p.full && pr) return `pr-check: every check but the journeys runs (${p.full}); the journey jobs run those`;
  if (p.full) return `quick-check: every check but the journeys runs (${p.full}); CI runs the journeys`;
  const lines = p.steps.map((s) => `  ${s.step}${s.because ? ` (${s.because})` : ""}`);
  return `quick-check: ${changed} changed file${changed === 1 ? "" : "s"}; journeys and model tests run in CI\n${lines.join("\n")}`;
}

/**
 * A step as the pre-push hook runs it (`pr` false) or as pr-check and ci-check run it: the hook checks ADRs for
 * review, so a Proposed record can be pushed while its pull request is discussed; CI refuses it (ADR 0000).
 */
export function hookStep(step: string, pr: boolean): string {
  return !pr && step === "adr-check" ? "adr-check --allow-proposed" : step;
}

/** The checks CI runs that quick-check never does: they need a display and minutes per journey. */
export const ciOnly = new Set(["journey-check"]);

/** A justfile as `just --dump --dump-format json` gives it, the parts quick-check reads. */
export interface Dump {
  recipes: Record<string, { dependencies: { recipe: string }[]; body: unknown }>;
  assignments: Record<string, { value: unknown }>;
  [key: string]: unknown;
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

/** A recipe and every recipe it depends on, directly or not. */
export function withDependencies(dump: Dump, recipe: string): Set<string> {
  const seen = new Set<string>();
  const queue = [recipe];
  while (queue.length) {
    const r = queue.pop()!;
    if (seen.has(r) || !dump.recipes[r]) continue;
    seen.add(r);
    queue.push(...dump.recipes[r].dependencies.map((d) => d.recipe));
  }
  return seen;
}

/**
 * The steps a justfile change asks for, from the dumps before (one per pushed base) and after: a changed, new or
 * removed recipe runs the local checks that are it, depend on it, or that it depends on, directly or not (`test`
 * runs its parts, `release-dry-run` runs mod-check). A change to `check`, `quick-check`, a setting, a variable or an
 * import needs every check.
 */
export function justfileSteps(before: Dump[], after: Dump, order: string[]): JustfileChange {
  const rest = (d: Dump) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== "recipes" && k !== "source"));
  const changed = new Set<string>();
  for (const old of before) {
    const a = rest(old), b = rest(after);
    const key = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().find((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    if (key) return { full: `the justfile's ${key === "assignments" ? "variables" : key} changed` };
    for (const name of new Set([...Object.keys(old.recipes), ...Object.keys(after.recipes)])) {
      if (JSON.stringify(old.recipes[name]) !== JSON.stringify(after.recipes[name])) changed.add(name);
    }
  }
  const full = [...changed].sort().find((r) => fullRecipes.has(r));
  if (full) return { full: `the ${full} recipe changed` };
  const local = order.filter((s) => !ciOnly.has(s));
  // Before and after: a recipe that a check stopped depending on, or that left `test`, still runs.
  const dumps = [...before, after];
  const steps = local.filter((step) => [...changed].some((r) =>
    dumps.some((d) => withDependencies(d, step).has(r) || withDependencies(d, r).has(step))));
  return { steps };
}

/** The justfiles at `rev`, dumped from a temp folder; null when git or just cannot. */
export function dumpAt(root: string, rev: string, just?: string): Dump | null {
  const listed = gitOut(root, ["ls-tree", "-r", "--name-only", "-z", rev]);
  if (listed === null) return null;
  const dir = mkdtempSync(join(tmpdir(), "quick-check-justfile-"));
  try {
    for (const path of listed.split("\0").filter((p) => /(^|\/)justfile$/.test(p))) {
      const text = gitOut(root, ["show", `${rev}:${path}`]);
      if (text === null) return null;
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    if (!existsSync(join(dir, "justfile"))) return null;
    try {
      return dumpJustfile(dir, just);
    } catch {
      return null;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The justfile change from `bases` to the working tree. */
export function justfileChangeSince(root: string, bases: string[], after: Dump, order: string[], just?: string): JustfileChange {
  if (bases.length === 0) return { full: "git cannot say what the justfile was" };
  const before: Dump[] = [];
  for (const base of bases) {
    const d = dumpAt(root, base, just);
    if (!d) return { full: `just cannot read the justfile at ${base.slice(0, 12)}` };
    before.push(d);
  }
  return justfileSteps(before, after, order);
}

/** The relative imports of a TypeScript file, as repo paths. */
export function importsOf(root: string, file: string): string[] {
  const text = readFileSync(join(root, file), "utf8");
  const found = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']+)["']/gm)].map((m) => m[1]);
  return found.map((spec) => toPosix(normalize(join(dirname(file), spec))));
}

/** The repo's `.ts` files a text names as paths from the root (`scripts/dev.ts`, `modules/x/scripts/y.ts`). */
export function tsPathsIn(text: string): string[] {
  return [...text.matchAll(/(?:^|[^\w./-])((?:scripts|modules)\/[\w./-]+?\.ts)\b/g)].map((m) => m[1]);
}

/** Every file under scripts/ that is not TypeScript, such as a check's allow list. */
function scriptDataFiles(root: string): string[] {
  return (readdirSync(join(root, "scripts"), { recursive: true }) as string[])
    .map((f) => `scripts/${toPosix(f)}`)
    .filter((f) => !f.endsWith(".ts") && !f.endsWith(".md") && !f.includes("node_modules/"));
}

/** The folder of the justfile that defines `recipe`: a module's (`modules/<m>`), or the root's (""). */
export function recipeDir(root: string, recipe: string): string {
  const defines = new RegExp(`^@?${recipe.replace(/[-]/g, "\\-")}\\b[^\\n=]*:`, "m");
  for (const m of listModules(root)) {
    const file = join(root, "modules", m, "justfile");
    if (existsSync(file) && defines.test(readFileSync(file, "utf8"))) return `modules/${m}`;
  }
  return "";
}

/**
 * The `.ts` files a recipe's body names: from the repo root, or from its justfile's folder (`source_directory()`, as
 * in `{{source_directory()}}/scripts/protocol.ts` or `../../scripts/protocol-needs.ts`). A glob names none.
 */
export function recipeScripts(root: string, dump: Dump, recipe: string): string[] {
  const body = JSON.stringify(dump.recipes[recipe]?.body ?? []);
  const dir = recipeDir(root, recipe);
  const found = new Set<string>();
  for (const [token] of body.matchAll(/[\w./-]*[\w-]\.ts\b/g)) {
    const rel = token.replace(/^\/+/, "");
    for (const candidate of [rel, join(dir, rel)]) {
      const path = toPosix(normalize(candidate));
      if (!path.startsWith("..") && existsSync(join(root, path))) found.add(path);
    }
  }
  return [...found];
}

/**
 * The files one check step uses: the `.ts` files its recipe and the recipes it depends on name, everything they
 * import or name as a repo path, directly or not, and the files under scripts/ whose name one of them mentions.
 */
export function filesOfStep(root: string, dump: Dump, step: string, data = scriptDataFiles(root), mentions = true): Set<string> {
  const seen = new Set<string>();
  const queue = [...withDependencies(dump, step)].flatMap((r) => recipeScripts(root, dump, r));
  const texts: string[] = [];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file) || !existsSync(join(root, file))) continue;
    seen.add(file);
    const text = readFileSync(join(root, file), "utf8");
    texts.push(text);
    queue.push(...importsOf(root, file), ...(mentions ? tsPathsIn(text) : []));
  }
  for (const f of data) if (texts.some((t) => t.includes(basename(f)))) seen.add(f);
  return seen;
}

/** The context for the repo at `root`: the justfile is the working tree's; `justfile` is left for the caller. */
export function contextOf(root: string, just?: string): Context & { dump: Dump } {
  const dump = dumpJustfile(root, just);
  const order = checkOrder(dump);
  const data = scriptDataFiles(root);
  const usedBy = new Map<string, string[]>();
  const justfileReaders: string[] = [];
  const githubReaders: string[] = [];
  for (const step of order.filter((s) => !ciOnly.has(s))) {
    const files = filesOfStep(root, dump, step, data);
    for (const f of files) usedBy.set(f, [...(usedBy.get(f) ?? []), step]);
    const texts = [JSON.stringify(dump.recipes[step]?.body ?? []), ...[...files].filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(root, f), "utf8"))];
    if (texts.some((t) => /justfile|JUST_EXECUTABLE|just_executable/.test(t))) justfileReaders.push(step);
    if (texts.some((t) => t.includes(".github"))) githubReaders.push(step);
  }
  const self = { recipes: { self: { dependencies: [], body: "node scripts/check/quick.ts" } }, assignments: {} };
  // quick-check runs no other script, so only its imports count; the paths it names are data.
  const selfScripts = new Set([...filesOfStep(root, self, "self", [], false)]);
  return { order, rustModules: rustModulesIn(root), usedBy, selfScripts, justfileReaders, githubReaders, dump };
}

/** The modules with their own Cargo workspace. */
export const rustModulesIn = (root: string) => listModules(root).filter((m) => existsSync(join(root, "modules", m, "Cargo.toml")));

/** What changed: the paths, and the commits they changed from (for the justfile's recipes). */
export interface Changes {
  paths: string[];
  bases: string[];
}

/** The paths changed since the merge base of HEAD with origin/main (working tree and untracked files included), or why not. */
export function changedPaths(root: string): Changes | { error: string } {
  const r = changedFiles(root);
  if ("error" in r) return r;
  const base = gitOut(root, ["merge-base", "HEAD", "origin/main"])?.trim();
  return { paths: r.files.map((f) => f.path), bases: base ? [base] : [] };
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
 * The paths a push changes (fast-checks design 2): each pushed commit against its merge base with origin/main (fetched
 * first) and against what the remote had (its old sha, when the push builds on it), and the working tree's changes, since the checks run on the
 * working tree. A deleted ref adds nothing; `deletions` says that every ref was deleted, which needs no check. The
 * full suite runs (an error) for a tag, for a commit that is not HEAD, which the checks of the working tree would not
 * see, and when git cannot say what changed.
 */
export function pushedPaths(root: string, refs: PushedRef[], fetchCeilingMs = 60_000): Changes | { deletions: true } | { error: string } {
  const live = refs.filter((r) => !zero.test(r.localSha));
  if (refs.length > 0 && live.length === 0) return { deletions: true };
  const head = gitOut(root, ["rev-parse", "HEAD"])?.trim();
  const paths = new Set<string>();
  const allBases = new Set<string>();
  // A stale origin/main makes main's newer commits look like the branch's own after a rebase. Offline, it stays as it
  // is, which only checks more; a fetch that hangs is cut off, and then every check runs.
  if (live.length) {
    const f = spawnSync("git", ["fetch", "--quiet", "--no-tags", "origin", "main"], { cwd: root, env: cleanGitEnv(), stdio: "ignore", timeout: fetchCeilingMs, killSignal: "SIGKILL" });
    if (f.signal || (f.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      return { error: `git fetch origin main did not finish in ${fetchCeilingMs / 1000} s` };
    }
  }
  for (const r of live) {
    if (r.localRef.startsWith("refs/tags/") || r.remoteRef.startsWith("refs/tags/")) return { error: `a tag is pushed (${r.remoteRef})` };
    if (r.localSha !== head) return { error: `${r.localRef} is not HEAD, and the checks run on the working tree` };
    // The whole branch against its merge base with origin/main, as CI sees it, so a change an earlier push brought is
    // checked again; and against what the remote had, for a branch that is not based on main, but only when the push
    // builds on it: after a rebase the old sha is not an ancestor, and the diff from it would hold main's changes.
    const known = !zero.test(r.remoteSha) && gitOut(root, ["merge-base", "--is-ancestor", r.remoteSha, r.localSha]) !== null;
    const mainBase = gitOut(root, ["merge-base", r.localSha, "origin/main"])?.trim();
    const bases = [...new Set([mainBase, known ? r.remoteSha : null].filter((b): b is string => !!b))];
    if (bases.length === 0) return { error: `git cannot find what ${r.remoteRef} had, or the merge base with origin/main` };
    for (const base of bases) {
      allBases.add(base);
      const diff = gitOut(root, ["diff", "--no-renames", "--name-only", "-z", base, r.localSha]);
      if (diff === null) return { error: `git diff ${base}..${r.localSha} failed` };
      for (const p of diff.split("\0").filter(Boolean)) paths.add(p);
    }
  }
  const tree = gitOut(root, ["diff", "--no-renames", "--name-only", "-z", "HEAD"]);
  const untracked = gitOut(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (tree === null || untracked === null) return { error: "git cannot list the working tree's changes" };
  for (const p of [...tree.split("\0"), ...untracked.split("\0")].filter(Boolean)) paths.add(p);
  return { paths: [...paths].sort(), bases: [...allBases] };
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
  const everything = process.argv.includes("--all");
  const forPr = process.argv.includes("--pr") || everything;
  const pushed = forPr ? [] : readPushed();
  const changed = everything ? { paths: [], bases: [] } : pushed.length ? pushedPaths(repoRoot, pushed) : changedPaths(repoRoot);
  if ("deletions" in changed) {
    console.log("quick-check: the push only deletes refs; nothing to check");
  } else {
    let p: Plan;
    let ctx: (Context & { dump: Dump }) | null = null;
    if (everything) {
      p = { full: "every check was asked for (--all)", steps: [] };
    } else if ("error" in changed) {
      p = { full: `${changed.error}, so it cannot tell what changed`, steps: [] };
    } else {
      ctx = contextOf(repoRoot, just);
      if (!forPr && changed.paths.some((path) => justfiles.some((g) => globMatches(g, path)))) {
        ctx.justfile = justfileChangeSince(repoRoot, changed.bases, ctx.dump, ctx.order, just);
      }
      p = (forPr ? prPlan : plan)(changed.paths, ctx);
    }
    console.log(describePlan(p, "error" in changed ? 0 : changed.paths.length, forPr));
    if (!onlyPlan) {
      {
        // In CI too, the journeys run in their own jobs (journey-check --shard), never here.
        const order = ctx?.order ?? checkOrder(dumpJustfile(repoRoot, just));
        for (const { step: planned } of p.full ? localSteps(order) : p.steps) {
          const step = hookStep(planned, forPr);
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
