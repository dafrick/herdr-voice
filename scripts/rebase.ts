// `just rebase-verify <pr>` (fast-checks design 6): whether a pull request must be rebased before it merges, or
// whether the CI result it has still holds. CI tested the pull request merged with the `main` it recorded (`just
// ci-base-report`, the `ci-base` artifact); a rebase is needed when `main` has since changed a file the pull request
// changes too, a path every check depends on, a name both sides take that must be unique (an ADR number, an OpenSpec
// change or spec), or anything that runs a check the pull request's files also run, beyond the text checks
// (quick-check's mapping). It exits 0 when no rebase is needed, and 1 when one is, when CI has not passed on the pull
// request's head, or when its run recorded no base.
//
//   node scripts/rebase.ts <pr>     (from the repo root, with gh logged in)
//   node scripts/rebase.ts record <file>   (CI: write the main this run tests, HEAD's first parent)
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { alwaysRun, ciFullSuite, contextOf, filesOfStep, fullSuite, recipeDir, stepsFor, withDependencies } from "./check/quick.ts";
import type { Context, Dump } from "./check/quick.ts";
import { globMatches, listModules } from "./lib/repo.ts";
import { cleanGitEnv } from "./lib/tools.ts";

export interface Verdict {
  needed: boolean;
  why: string;
}

/** The names a path takes that must be unique across the repo: its ADR number, OpenSpec change, or spec. */
export function uniqueNames(path: string): string[] {
  const names: string[] = [];
  const adr = path.match(/^docs\/adrs\/(\d{4})-/);
  if (adr) names.push(`ADR ${adr[1]}`);
  const change = path.match(/^openspec\/changes\/(?:archive\/\d{4}-\d{2}-\d{2}-)?([^/]+)\//);
  if (change && change[1] !== "archive") names.push(`the OpenSpec change ${change[1]}`);
  const spec = path.match(/^openspec\/(?:changes\/(?:archive\/)?[^/]+\/)?specs\/([^/]+\/[^/]+)\//);
  if (spec) names.push(`the spec ${spec[1]}`);
  return names;
}

const textChecks = new Set(alwaysRun.map((s) => s.split(" ")[0]));

/**
 * The workflows `required` does not depend on, each with the recipes it runs: such a workflow counts only for those
 * and for actions-check. A workflow not in the map (ci.yml, one it calls, one that could not be read), a shared action
 * under `.github/actions/` and any other `.github/` file count as everything, as `ciFullSuite` has it.
 */
export type Workflows = Map<string, string[] | null>;

/** The recipes a workflow's `run:` steps call (`nix develop -c just <recipe>`), in order, each once. */
export function workflowSteps(text: string): string[] {
  return [...new Set([...text.matchAll(/\bjust ([a-z][a-z0-9-]*)/g)].map((m) => m[1]))];
}

/** The local workflows a workflow calls (`uses: ./.github/workflows/<file>`): part of what it runs. */
export function calledWorkflows(text: string): string[] {
  return [...new Set([...text.matchAll(/uses:\s*\.\/(\.github\/workflows\/[^\s@#]+)/g)].map((m) => m[1]))];
}

/** The steps a narrowed workflow runs, or undefined when `f` is not one (see `Workflows`). */
function workflowChecks(f: string, workflows: Workflows): string[] | undefined {
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)) return undefined;
  const steps = workflows.get(f);
  return steps ? [...steps, "actions-check"] : undefined;
}

/**
 * What a recipe reads, as globs, or null when rebase-verify cannot tell. A workflow outside `required` counts for these
 * too: main changing a fuzz target overlaps a pull request that changes how fuzz.yml runs it.
 */
export type RecipeInputs = (recipe: string) => string[] | null;

/**
 * The modules a text names, by path (`modules/earful/fuzz`) or by path parts (`"modules", "earful"`); "all" when it
 * names `modules` in any other way, such as `modules/${m}`, since then it may read any of them.
 */
export function moduleRefs(text: string): Set<string> | "all" {
  const found = new Set<string>();
  const named = /\bmodules(?:\/|["'`]\s*,\s*["'`])([a-z][a-z0-9-]*)/g;
  for (const m of text.matchAll(named)) found.add(m[1]);
  const all = [...text.matchAll(/\bmodules\b/g)].length;
  return all > [...text.matchAll(named)].length ? "all" : found;
}

/** Paths as globs: a folder a script names stands for every file in it. */
function dirsAsGlobs(root: string, paths: string[]): string[] {
  return paths.map((f) => (statSync(join(root, f), { throwIfNoEntry: false })?.isDirectory() ? `${f}/**` : f));
}

/**
 * Each recipe's inputs, as quick-check maps a check's: the `.ts` files it and its dependencies run, import or name
 * (`filesOfStep`), and every file of each module that its body, its justfile or those files name (a module's crates
 * build together). A recipe that is not in the justfile is null, and so is one that is no check and names nothing.
 */
export function recipeInputs(root: string, dump: Dump, order: string[]): RecipeInputs {
  const modules = new Set(listModules(root));
  return (recipe) => {
    if (!dump.recipes[recipe]) return null;
    const files = [...filesOfStep(root, dump, recipe)];
    const texts = [...withDependencies(dump, recipe)].map((r) => JSON.stringify(dump.recipes[r].body));
    for (const f of files) if (f.endsWith(".ts") && existsSync(join(root, f))) texts.push(readFileSync(join(root, f), "utf8"));
    const named = new Set<string>();
    for (const r of withDependencies(dump, recipe)) {
      const dir = recipeDir(root, r);
      if (dir) named.add(dir.slice("modules/".length));
    }
    for (const t of texts) {
      const refs = moduleRefs(t);
      if (refs === "all") return [...dirsAsGlobs(root, files), "modules/**"];
      for (const m of refs) if (modules.has(m)) named.add(m);
    }
    const globs = [...dirsAsGlobs(root, files), ...[...named].sort().map((m) => `modules/${m}/**`)];
    return globs.length || order.includes(recipe) ? globs : null;
  };
}

/**
 * Why one side's workflow outside `required` overlaps the other side's files through what its recipes read, or null.
 * A recipe whose inputs are unknown makes the workflow count as everything.
 */
function readsOverlap(files: string[], others: string[], side: "pr" | "main", workflows: Workflows, inputsOf: RecipeInputs): string | null {
  for (const f of [...files].sort()) {
    if (!workflowChecks(f, workflows)) continue;
    for (const recipe of workflows.get(f) ?? []) {
      const globs = inputsOf(recipe);
      const of = `${recipe} of ${f}${side === "main" ? " on main" : ""}`;
      if (globs === null) return `${side === "pr" ? "the pull request" : "main"} changes ${f}, and rebase-verify cannot tell what it reads (${of}), so it counts as every check`;
      const hit = [...others].sort().find((o) => globs.some((g) => globMatches(g, o)));
      if (hit) return side === "pr" ? `main changed ${hit} since CI ran, which ${of} reads` : `the pull request changes ${hit}, which ${of} reads`;
    }
  }
  return null;
}

/** The checks beyond the text ones that `files` run, or null when one of them needs every check. */
function checksOf(files: string[], ctx: Context, workflows: Workflows): { checks: Map<string, string>; every: string | null } {
  const checks = new Map<string, string>();
  for (const f of [...files].sort()) {
    const steps = workflowChecks(f, workflows) ?? stepsFor(f, ctx);
    if (steps === null) return { checks, every: f };
    for (const s of steps) {
      const recipe = s.split(" ")[0];
      if (!textChecks.has(recipe) && !checks.has(recipe)) checks.set(recipe, f);
    }
  }
  return { checks, every: null };
}

/**
 * A path CI runs every check for, a script a check uses, or a path quick-check cannot map; not a workflow `required`
 * does not depend on, which counts only for what it runs (`Workflows`).
 */
function everyCheckPath(f: string, ctx: Context, workflows: Workflows): boolean {
  if (workflowChecks(f, workflows)) return false;
  return [...fullSuite, ...ciFullSuite].some((g) => globMatches(g, f)) || ctx.selfScripts.has(f) || ctx.usedBy.has(f) || stepsFor(f, ctx) === null;
}

/** The decision from the files the pull request changes and the files `main` changed since the main CI tested. */
export function decide(
  prFiles: string[], mainFiles: string[], ctx: Context, mainDeleted: string[] = [], workflows: Workflows = new Map(), inputsOf: RecipeInputs = () => null,
): Verdict {
  if (mainFiles.length === 0) return { needed: false, why: "main has not changed since CI tested the pull request" };
  // A pull request that changes what the checks are never ran its checks on main's new files.
  const changesChecks = [...prFiles].sort().find((f) => everyCheckPath(f, ctx, workflows));
  if (changesChecks) return { needed: true, why: `the pull request changes ${changesChecks}, which every check depends on, and main changed since CI ran` };
  const deleted = [...mainDeleted].sort()[0];
  if (deleted) return { needed: true, why: `main deleted or renamed ${deleted} since CI ran, which the docs and link checks read` };
  const pr = new Set(prFiles);
  const shared = [...new Set(mainFiles)].filter((f) => pr.has(f)).sort();
  if (shared.length) return { needed: true, why: `main changed ${shared.join(", ")} since CI ran, and so does the pull request` };
  const prNames = new Set(prFiles.flatMap(uniqueNames));
  const name = [...new Set(mainFiles.flatMap(uniqueNames))].sort().find((n) => prNames.has(n));
  if (name) {
    return { needed: true, why: name.startsWith("ADR") ? `main and the pull request both add ${name}` : `main and the pull request both change ${name}` };
  }
  // A workflow outside `required` against what the other side changed in the files its recipes read.
  const reads = readsOverlap(prFiles, mainFiles, "pr", workflows, inputsOf) ?? readsOverlap(mainFiles, prFiles, "main", workflows, inputsOf);
  if (reads) return { needed: true, why: reads };
  // What CI runs every check for, a script a check uses, or a path quick-check cannot map.
  const everyCheck = [...mainFiles].sort().find((f) => everyCheckPath(f, ctx, workflows));
  if (everyCheck) return { needed: true, why: `main changed ${everyCheck} since CI ran, which every check depends on` };
  const mine = checksOf(prFiles, ctx, workflows);
  const theirs = checksOf(mainFiles, ctx, workflows);
  const both = [...theirs.checks.keys()].find((c) => mine.checks.has(c));
  if (both) {
    return { needed: true, why: `main changed ${theirs.checks.get(both)} and the pull request ${mine.checks.get(both)}: both run ${both}` };
  }
  return { needed: false, why: `main changed ${mainFiles.length} file${mainFiles.length === 1 ? "" : "s"} since CI ran, none that the pull request changes, that every check depends on, or that runs a check the pull request's files run` };
}

/** The sha a CI run recorded as the main it tested, or null. */
export function testedBase(text: string): string | null {
  const sha = text.trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

function git(root: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout;
}

const names = (out: string) => out.split("\0").filter(Boolean);

/**
 * The files `head` changes against the `main` CI tested (`tested`), and the files `main` changed since. Both from
 * git, with renames as both sides.
 */
export function changedSince(root: string, head: string, tested: string, main: string): { prFiles: string[]; mainFiles: string[]; mainDeleted: string[] } {
  const base = git(root, ["merge-base", tested, head]).trim();
  return {
    prFiles: names(git(root, ["diff", "--no-renames", "--name-only", "-z", base, head])),
    mainFiles: names(git(root, ["diff", "--no-renames", "--name-only", "-z", tested, main])),
    // Without rename detection a renamed file is a deletion too.
    mainDeleted: names(git(root, ["diff", "--no-renames", "--diff-filter=D", "--name-only", "-z", tested, main])),
  };
}

function gh(args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.error || r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout;
}

/** The main the CI run `runId` recorded (its `ci-base` artifact), or null when it has none. */
function recordedBase(runId: number): string | null {
  const dir = mkdtempSync(join(tmpdir(), "rebase-verify-"));
  try {
    const r = spawnSync("gh", ["run", "download", String(runId), "-n", "ci-base", "-D", dir], { encoding: "utf8" });
    if (r.error || r.status !== 0 || !existsSync(join(dir, "base.txt"))) return null;
    return testedBase(readFileSync(join(dir, "base.txt"), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** quick-check's context for the repo at `root`; a checkout without scripts/check/ (a test's fixture) maps nothing. */
function contextIn(root: string): Context & { dump?: Dump } {
  if (existsSync(join(root, "scripts/check"))) return contextOf(root);
  return { order: [], rustModules: [], usedBy: new Map(), selfScripts: new Set(), justfileReaders: [], githubReaders: [] };
}

/** The verdict for pull request `pr`, from GitHub (its head, its latest CI run and the base it recorded) and git. */
export function verify(root: string, pr: string): Verdict {
  const head = gh(["pr", "view", pr, "--json", "headRefOid", "--jq", ".headRefOid"]).trim();
  const runs = JSON.parse(gh(["run", "list", "--workflow", "ci.yml", "--event", "pull_request", "--commit", head, "--limit", "1", "--json", "databaseId,status,conclusion"])) as
    { databaseId: number; status: string; conclusion: string }[];
  const ci = runs[0];
  if (!ci) return { needed: true, why: `CI has not run on the head ${head.slice(0, 12)}; push or re-run it` };
  if (ci.status !== "completed") return { needed: true, why: "CI is still running on the head; wait for it" };
  if (ci.conclusion !== "success") return { needed: true, why: `CI on the head ended ${ci.conclusion}; fix that first` };
  const tested = recordedBase(ci.databaseId);
  if (!tested) return { needed: true, why: "CI did not record the main it tested (the ci-base artifact); rebase to run it again" };
  git(root, ["fetch", "--quiet", "origin", "main", `pull/${pr}/head`]);
  const { prFiles, mainFiles, mainDeleted } = changedSince(root, head, tested, "origin/main");
  const ctx = contextIn(root);
  const inputs: RecipeInputs = ctx.dump ? recipeInputs(root, ctx.dump, ctx.order) : () => null;
  return decide(prFiles, mainFiles, ctx, mainDeleted, workflowsAt(root, prFiles, mainFiles, head, "origin/main"), inputs);
}

/**
 * The changed workflows `required` does not depend on, with what each runs, read on its own side (the pull request's
 * head, or main). ci.yml and every workflow it calls, on either side, stay out of the map, and so does a workflow
 * that cannot be read there: they count as everything.
 */
export function workflowsAt(root: string, prFiles: string[], mainFiles: string[], head: string, main: string): Workflows {
  const show = (ref: string, f: string) => {
    const r = spawnSync("git", ["show", `${ref}:${f}`], { cwd: root, encoding: "utf8", env: cleanGitEnv() });
    return r.status === 0 ? r.stdout : null;
  };
  const ci = ".github/workflows/ci.yml";
  const required = new Set([ci, ...[head, main].flatMap((ref) => calledWorkflows(show(ref, ci) ?? ""))]);
  const workflows: Workflows = new Map();
  for (const [ref, files] of [[head, prFiles], [main, mainFiles]] as const) {
    for (const f of files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f) && !required.has(f))) {
      const text = show(ref, f);
      // Read on both sides, a workflow keeps the recipes of both; unreadable on either, it counts as everything.
      if (text === null || workflows.get(f) === null) workflows.set(f, null);
      else workflows.set(f, [...new Set([...(workflows.get(f) ?? []), ...workflowSteps(text)])]);
    }
  }
  return workflows;
}

/** CI: write the main this run tests, the first parent of the merge commit actions/checkout made, to `file`. */
export function recordBase(root: string, file: string): void {
  const sha = git(root, ["rev-parse", "HEAD^1"]).trim();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${sha}\n`);
}

if (import.meta.main && process.argv[2] === "record") {
  recordBase(process.cwd(), process.argv[3] ?? ".dev/ci-base/base.txt");
} else if (import.meta.main) {
  const pr = process.argv[2];
  if (!pr || !/^\d+$/.test(pr)) {
    console.error("usage: node scripts/rebase.ts <pull request number>");
    process.exit(2);
  }
  try {
    const v = verify(process.cwd(), pr);
    console.log(`rebase-verify: #${pr}: ${v.needed ? "rebase needed" : "no rebase needed"}: ${v.why}`);
    process.exitCode = v.needed ? 1 : 0;
  } catch (e) {
    console.error(`rebase-verify: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
