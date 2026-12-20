// `just rebase-verify <pr>` (fast-checks design 6): whether a pull request must be rebased before it merges, or
// whether the CI result it has still holds. CI tested the pull request merged with the `main` of the moment its run
// started; a rebase is needed when `main` has since changed a file the pull request changes too, or a path every
// check depends on (the fail-safe paths of scripts/check/quick.ts). It exits 0 when no rebase is needed, and 1 when
// one is, or when CI has not passed on the pull request's head.
//
//   node scripts/rebase.ts <pr>     (from the repo root, with gh logged in)
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ciFullSuite, contextOf, fullSuite, rustModulesIn, stepsFor } from "./check/quick.ts";
import { globMatches } from "./lib/repo.ts";
import { cleanGitEnv } from "./lib/tools.ts";

export interface Verdict {
  needed: boolean;
  why: string;
}

/** The decision from the files the pull request changes and the files `main` changed since its CI run. */
export function decide(prFiles: string[], mainFiles: string[], rustModules: string[], checkScripts: Set<string> = new Set()): Verdict {
  if (mainFiles.length === 0) return { needed: false, why: "main has not changed since CI tested the pull request" };
  const pr = new Set(prFiles);
  const shared = [...new Set(mainFiles)].filter((f) => pr.has(f)).sort();
  if (shared.length) return { needed: true, why: `main changed ${shared.join(", ")} since CI ran, and so does the pull request` };
  // What CI runs every check for, a script a check uses, or a path quick-check cannot map.
  const ctx = { order: [], rustModules, usedBy: new Map(), selfScripts: checkScripts, justfileReaders: [], githubReaders: [] };
  const everyCheck = [...mainFiles].sort().find((f) =>
    [...fullSuite, ...ciFullSuite].some((g) => globMatches(g, f)) || checkScripts.has(f) || stepsFor(f, ctx) === null);
  if (everyCheck) return { needed: true, why: `main changed ${everyCheck} since CI ran, which every check depends on` };
  return { needed: false, why: `main changed ${mainFiles.length} file${mainFiles.length === 1 ? "" : "s"} since CI ran, none that the pull request changes or that every check depends on` };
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
export function changedSince(root: string, head: string, tested: string, main: string): { prFiles: string[]; mainFiles: string[] } {
  const base = git(root, ["merge-base", tested, head]).trim();
  return {
    prFiles: names(git(root, ["diff", "--no-renames", "--name-only", "-z", base, head])),
    mainFiles: names(git(root, ["diff", "--no-renames", "--name-only", "-z", tested, main])),
  };
}

/** The newest commit of `main` (first parent) made before `time`: what a run started then merged the pull request with. */
export function mainAt(root: string, main: string, time: string): string | null {
  return git(root, ["rev-list", "-1", "--first-parent", `--before=${time}`, main]).trim() || null;
}

function gh(args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.error || r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout;
}

/** The verdict for pull request `pr`, from GitHub (its head and its latest CI run) and git in `root`. */
export function verify(root: string, pr: string): Verdict {
  const head = gh(["pr", "view", pr, "--json", "headRefOid", "--jq", ".headRefOid"]).trim();
  const runs = JSON.parse(gh(["run", "list", "--workflow", "ci.yml", "--event", "pull_request", "--commit", head, "--limit", "1", "--json", "createdAt,status,conclusion"])) as
    { createdAt: string; status: string; conclusion: string }[];
  const ci = runs[0];
  if (!ci) return { needed: true, why: `CI has not run on the head ${head.slice(0, 12)}; push or re-run it` };
  if (ci.status !== "completed") return { needed: true, why: "CI is still running on the head; wait for it" };
  if (ci.conclusion !== "success") return { needed: true, why: `CI on the head ended ${ci.conclusion}; fix that first` };
  git(root, ["fetch", "--quiet", "origin", "main", `pull/${pr}/head`]);
  const tested = mainAt(root, "origin/main", ci.createdAt);
  if (!tested) return { needed: true, why: `no commit of main is older than the CI run (${ci.createdAt})` };
  const { prFiles, mainFiles } = changedSince(root, head, tested, "origin/main");
  // A checkout without scripts/check/ (a test's fixture) has no check scripts to follow.
  let checkScripts = new Set<string>();
  if (existsSync(join(root, "scripts/check"))) {
    const c = contextOf(root);
    checkScripts = new Set([...c.usedBy.keys(), ...c.selfScripts]);
  }
  return decide(prFiles, mainFiles, rustModulesIn(root), checkScripts);
}

if (import.meta.main) {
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
