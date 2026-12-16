// `just just-check`: every recipe has a doc comment and a group and is named noun then verb, every `*-check`
// recipe is in the `check` group, and `just check` runs every recipe in that group (ADR 0004, design 2).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listModules, report, repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { run } from "../lib/tools.ts";

/** Short names agents try first, allowed without a noun (ADR 0004). */
const standardNames = new Set(["help", "check", "test", "fmt"]);

/**
 * The verbs a recipe name may end with. A new verb is added here, in review, so names stay predictable for agents.
 */
export const verbs = ["check", "test", "new", "list", "gen", "build", "run", "clean", "dry-run", "install"];

/**
 * Checks not yet in `check_steps`, each with the reason. Remove an entry when its check joins `just check`; one
 * that is in `check_steps` as well fails, so the list cannot go stale.
 */
export const notYetInCheck: Record<string, string> = {
  "journey-check": "add-repo-foundation 2.11: joins just check once CI runs it on the runner (Weston, lavapipe), after the CI workflow lands",
};

/** The variable that lists, in order, the steps `just check` runs. */
const stepsVariable = "check_steps";

/** True for a standard short name, or a lower-case noun (one or more words) followed by a known verb. */
export function isNounVerb(name: string): boolean {
  if (standardNames.has(name)) return true;
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(name)) return false;
  return verbs.some((v) => name.endsWith(`-${v}`) && name.length > v.length + 1);
}

interface Recipe {
  name: string;
  doc: string | null;
  private: boolean;
  attributes: (string | Record<string, string>)[];
}

interface Dump {
  recipes: Record<string, Recipe>;
  assignments: Record<string, { value: unknown }>;
}

/** The groups of a recipe, from its `[group(...)]` attributes. */
function groups(r: Recipe): string[] {
  return r.attributes.flatMap((a) => (typeof a === "object" && "group" in a ? [a.group] : []));
}

/** The justfile (root or a module's) that defines `name`, for the problem report. */
function definingFile(root: string, name: string): string {
  const files = ["justfile", ...listModules(root).map((m) => `modules/${m}/justfile`)];
  const re = new RegExp(String.raw`^@?${name.replace(/[-]/g, "\\-")}(\s|:)`, "m");
  return files.find((f) => existsSync(join(root, f)) && re.test(readFileSync(join(root, f), "utf8"))) ?? "justfile";
}

/** Every recipe problem in the justfile at `root` (with its imports). */
export function checkJustfile(root: string): Problem[] {
  const r = run(process.env.JUST_EXECUTABLE || "just", ["--justfile", join(root, "justfile"), "--dump", "--dump-format", "json"], { cwd: root });
  if (r.status !== 0) return [{ file: "justfile", rule: "just.parse", message: r.output.trim() }];
  const dump = JSON.parse(r.output) as Dump;
  const recipes = Object.values(dump.recipes).filter((x) => !x.private);
  const problems: Problem[] = [];
  const add = (name: string, rule: string, message: string) =>
    problems.push({ file: name ? definingFile(root, name) : "justfile", rule, message });

  for (const rec of recipes) {
    const g = groups(rec);
    if (!rec.doc?.trim()) add(rec.name, "just.doc", `recipe ${rec.name} has no doc comment (a # line above it)`);
    if (g.length === 0) add(rec.name, "just.group", `recipe ${rec.name} has no [group(...)]`);
    if (!isNounVerb(rec.name)) {
      add(rec.name, "just.name", `recipe ${rec.name} is not noun-verb (such as adr-new); the last word must be one of: ${verbs.join(", ")}`);
    }
    if (rec.name.endsWith("-check") && !g.includes("check")) {
      add(rec.name, "just.check-group", `recipe ${rec.name} ends in -check but is not in the check group`);
    }
  }

  const stepsValue = dump.assignments[stepsVariable]?.value;
  if (typeof stepsValue !== "string") {
    add("", "just.check-step", `the root justfile must set ${stepsVariable} to the steps just check runs`);
    return problems;
  }
  const steps = stepsValue.split(/\s+/).filter(Boolean);
  const names = new Set(recipes.map((x) => x.name));
  for (const rec of recipes) {
    const isCheck = groups(rec).includes("check") || rec.name.endsWith("-check");
    if (rec.name in notYetInCheck) {
      if (steps.includes(rec.name)) add(rec.name, "just.check-step", `recipe ${rec.name} is in ${stepsVariable}; remove it from notYetInCheck in scripts/check/just.ts`);
      continue;
    }
    if (rec.name !== "check" && isCheck && !steps.includes(rec.name)) {
      add(rec.name, "just.check-step", `recipe ${rec.name} is not in ${stepsVariable}, so just check does not run it`);
    }
  }
  for (const s of steps) {
    if (!names.has(s)) add("", "just.check-step", `${stepsVariable} names ${s}, which is not a recipe`);
  }
  return problems;
}

if (import.meta.main) report("just-check", checkJustfile(repoRoot));
