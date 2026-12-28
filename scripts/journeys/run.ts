// `just journey-run` and `just journey-check` (ADR 0021, storyboards-as-artifacts designs 4, 7 and 8). Run through
// scripts/dev.ts, so herdr-app's files stay under .dev/ (design 2i).
//
//   node scripts/journeys/run.ts run [journey…|smoke|all]  run the named journeys, the @smoke paths, or by default
//                                                    what the changes select;
//                                                    write their storyboards to .dev/journeys/storyboards/, and
//                                                    rewrite a module's pictures (its docs/demo.gif, its
//                                                    preview.png) that changed
//   node scripts/journeys/run.ts check [all]         run the selected journeys and fail when one fails, a
//                                                    picture is stale or the smoke set misses a call; `all` runs every
//                                                    journey and needs no git history. Locally it skips the paths
//                                                    that passed with the same files (stamp.ts).
//   node scripts/journeys/run.ts check [all] --shard=<i>/<n>   CI: run shard i of n of the selection, whole journeys
//                                                    balanced by their number of paths, and write its report
//   node scripts/journeys/run.ts check [all] --merge  CI: merge the shards' reports and storyboards from
//                                                    .dev/journeys/shards/, then check the pictures and the smoke
//                                                    coverage and write the summary, as an unsharded check does
//   node scripts/journeys/run.ts plan [all]          print the selection and run nothing
//
// Journeys pass or fail as tests: their screenshots are never compared with committed ones; only the pictures a
// journey writes into its module (`journeyOptions.pictures`) are.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { formatProblem, repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { cleanGitEnv } from "../lib/tools.ts";
import { pictureDifference } from "./lib/output.ts";
import { failuresDir, journeyProjects, picturesDir, storyboardsDir } from "./lib/projects.ts";
import type { JourneyProjectSpec } from "./lib/projects.ts";
import { coverageProblems, requiredSet } from "./lib/coverage.ts";
import { resultsFile } from "./lib/plan.ts";
import type { PathResult, Plan } from "./lib/plan.ts";
import { describeSelection, selectChanged, smokeTag } from "./select.ts";
import { pathsToRun, readStamp, stampHash, writeStampAfter } from "./stamp.ts";
import { summaryFile } from "./summary.ts";
import type { RunSummary } from "./summary.ts";
import type { Selection } from "./select.ts";

const configDir = join(repoRoot, "scripts/journeys");
const config = join(configDir, "playwright.config.ts");

/** One path of a journey: one test, as Playwright lists it. */
export interface JourneyPath {
  project: string;
  /** The journey file, relative to the repo root. */
  file: string;
  /** The titles of its describes and the test. */
  titles: string[];
  tags: string[];
}

/** A path's name in logs, the test list and the stamp: `project › file › describe › title`. */
export const pathId = (p: JourneyPath) => [p.project, p.file, ...p.titles].join(" › ");

/** The journey's name: its file name without `.journey.ts`. */
export const journeyOfFile = (file: string) => basename(file).replace(/\.journey\.ts$/, "");

/**
 * The environment Playwright runs with: no browser download, and its transform cache in the dev folder's cache, not
 * in TMPDIR, where `dev.ts guard` counts it as a leftover (#219).
 */
function playwrightEnv(env: Record<string, string>): NodeJS.ProcessEnv {
  const dev = env.HERDR_VOICE_DEV_DIR || process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev");
  return { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", PLAYWRIGHT_TRANSFORM_CACHE_DIR: join(dev, "cache/playwright-transform"), ...env };
}

/** `playwright <args>` through pnpm; its status and, captured, its output (stdout then stderr). */
function playwright(args: string[], env: Record<string, string>): { status: number; output: string } {
  const r = spawnSync("pnpm", ["exec", "playwright", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: playwrightEnv(env),
  });
  if (r.error) return { status: 127, output: `pnpm: ${r.error.message}; enter the dev shell (nix develop)` };
  return { status: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** A run of `config`'s tests (`args` as `playwright test` takes them) with its own reporters. */
export function runPlaywright(cfg: string, args: string[], env: Record<string, string> = {}): { status: number; output: string } {
  return playwright(["test", "-c", cfg, ...args], env);
}

/**
 * One shard: the tests in `list` (a test list), reported only as a blob (`blob`) and to the log; the journey reporter
 * runs at the merge, over every shard's paths (`mergeBlobs`), so storyboards and the shared-step checks see whole
 * journeys whichever shard ran each path.
 */
export function runBlob(cfg: string, list: string, blob: string, env: Record<string, string> = {}): { status: number; output: string } {
  return playwright(["test", "-c", cfg, "--test-list", list, "--reporter=list,blob"], { ...env, PLAYWRIGHT_BLOB_OUTPUT_FILE: blob });
}

/**
 * The merge: every blob report in `dir` replayed through `cfg`'s reporters (the log and the journey reporter). It
 * fails as one run fails: on a failed path, and on a problem the journey reporter found, which `merge-reports` does
 * not count, so it is read from the reporter's file (`reporterProblemsFile`); without that file the reporter did not
 * run, which fails too.
 */
export function mergeBlobs(cfg: string, dir: string, env: Record<string, string> = {}): { status: number; output: string } {
  const problemsFile = join(env.HERDR_VOICE_DEV_DIR || process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev"), "journeys/reporter-problems.txt");
  rmSync(problemsFile, { force: true });
  const r = playwright(["merge-reports", "-c", cfg, dir], env);
  if (!existsSync(problemsFile)) return { status: 1, output: `${r.output}\njourney-check: the journey reporter did not run at the merge\n` };
  const problems = readFileSync(problemsFile, "utf8").trim();
  return { status: r.status !== 0 || problems ? 1 : 0, output: r.output };
}

function pnpmPlaywright(args: string[], env: Record<string, string>, capture: boolean): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("pnpm", ["exec", "playwright", "test", "-c", config, ...args], {
    cwd: repoRoot,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: playwrightEnv(env),
  });
  if (r.error) return { status: 127, stdout: "", stderr: `pnpm: ${r.error.message}; enter the dev shell (nix develop)` };
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

interface ListedSuite {
  title: string;
  file?: string;
  specs?: { title: string; file: string; tags?: string[]; tests: { projectName: string; tags?: string[] }[] }[];
  suites?: ListedSuite[];
}

/** Every path of every journey, from Playwright's JSON listing (`--list`), which loads the files and runs nothing. */
export function parseListing(json: string): JourneyPath[] {
  const out: JourneyPath[] = [];
  const walk = (s: ListedSuite, titles: string[]) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests) {
        const file = relative(repoRoot, join(configDir, spec.file)).split("\\").join("/");
        out.push({ project: t.projectName, file, titles: [...titles, spec.title], tags: [...new Set([...(spec.tags ?? []), ...(t.tags ?? [])])].map((x) => x.replace(/^@?/, "@")) });
      }
    }
    for (const c of s.suites ?? []) walk(c, [...titles, c.title]);
  };
  for (const fileSuite of (JSON.parse(json) as { suites: ListedSuite[] }).suites) walk(fileSuite, []);
  return out;
}

function listPaths(): JourneyPath[] {
  const r = pnpmPlaywright(["--list", "--reporter=json"], {}, true);
  if (r.status !== 0) throw new Error(`playwright could not list the journeys:\n${r.stderr}${r.stdout.slice(0, 4000)}`);
  return parseListing(r.stdout);
}

/** The paths a selection takes. */
export function pathsFor(s: Selection, paths: JourneyPath[]): JourneyPath[] {
  if (s.all) return paths;
  return paths.filter((p) => (s.smoke !== null && p.tags.includes("@smoke")) || s.journeys.has(p.file));
}

/** Playwright's `--test-list` file: one path per line, its file relative to the config's folder. */
export function testList(paths: JourneyPath[]): string {
  return paths.map((p) => {
    for (const t of p.titles) if (/[›>]/.test(t)) throw new Error(`${p.file}: title "${t}" has › or >, which a test list cannot hold`);
    return [`[${p.project}]`, relative(configDir, join(repoRoot, p.file)).split("\\").join("/"), ...p.titles].join(" › ");
  }).join("\n") + "\n";
}

/** What the pages name as their commit: the short hash, with "and local changes" when the tree differs from it. */
export function commitName(root = repoRoot): string {
  const head = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: root, encoding: "utf8", env: cleanGitEnv() });
  if (head.status !== 0) return "an unknown commit";
  const dirty = spawnSync("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: root, encoding: "utf8", env: cleanGitEnv() });
  return `${head.stdout.trim()}${dirty.stdout.trim() ? " and local changes" : ""}`;
}

/** The plan for the reporter: the commit and each journey's number of paths in all. */
export function planOf(all: JourneyPath[], commit: string): Plan {
  const totals: Plan["totals"] = {};
  for (const p of all) {
    const j = journeyOfFile(p.file);
    (totals[p.project] ??= {})[j] = (totals[p.project][j] ?? 0) + 1;
  }
  return { commit, totals };
}

/** The pictures a run wrote for a project, by their path in the module's folder. */
export function freshPictures(p: JourneyProjectSpec, out = storyboardsDir()): string[] {
  return listTree(picturesDir(join(out, p.name)));
}

function listTree(dir: string, rel = ""): string[] {
  if (!existsSync(join(dir, rel))) return [];
  return readdirSync(join(dir, rel), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listTree(dir, join(rel, e.name)) : [join(rel, e.name)]))
    .sort();
}

/** What a picture file is, from its bytes: a GIF, an animated PNG (it has an `acTL` chunk) or a still. */
export function pictureKind(file: string): "gif" | "apng" | "still" {
  if (file.endsWith(".gif")) return "gif";
  const head = readFileSync(file);
  const idat = head.indexOf("IDAT");
  const actl = head.indexOf("acTL");
  return actl >= 0 && (idat < 0 || actl < idat) ? "apng" : "still";
}

/**
 * The problems with a project's pictures after a passing run: a picture the run made that is not committed or
 * differs from the committed one beyond the tolerance; and, when every path of the project ran (`ranAll`), a file
 * in the module's `docs/` folder that no journey made, which is left over.
 */
export function pictureProblems(
  project: JourneyProjectSpec, root: string, out: string, ranAll: boolean,
  differ: (kind: ReturnType<typeof pictureKind>, a: string, b: string) => string | null = pictureDifference,
): Problem[] {
  const fix = "run `just journey-run <its journey>` and commit it";
  const problems: Problem[] = [];
  const fresh = freshPictures(project, out);
  for (const rel of fresh) {
    const file = `${project.dir}/${rel}`;
    const committed = join(root, file);
    const made = join(picturesDir(join(out, project.name)), rel);
    if (!existsSync(committed)) {
      problems.push({ file, rule: "journey.picture", message: `the picture is not committed; ${fix}` });
      continue;
    }
    const why = differ(pictureKind(made), committed, made);
    if (why) problems.push({ file, rule: "journey.picture", message: `the picture is out of date: ${why}; ${fix}` });
  }
  if (ranAll) {
    for (const rel of listTree(join(root, project.dir, "docs")).map((f) => join("docs", f))) {
      if (fresh.includes(rel)) continue;
      problems.push({ file: `${project.dir}/${rel}`, rule: "journey.picture", message: "the picture is left over: no journey makes it; delete it" });
    }
  }
  return problems;
}

/** Why journeys cannot run here, or null when they can: Linux, in the dev shell (herdr-app and lavapipe). */
export function cannotRun(env: NodeJS.ProcessEnv, platform: string = process.platform): string | null {
  if (platform !== "linux") return "journeys run on Linux only (ADR 0021); run them in the dev container";
  if (!env.EARFUL_JOURNEY_VK_ICD) return "EARFUL_JOURNEY_VK_ICD is not set; enter the dev shell (nix develop)";
  const found = spawnSync("sh", ["-c", "command -v herdr-app"], { env }).status === 0;
  return found ? null : "herdr-app not found; enter the dev shell (nix develop)";
}

/** Where storyboards were committed before ADR 0021; .gitignore keeps them out, this rule catches a forced add. */
export const committedStoryboards = ["modules/*/docs/journeys/**", "scripts/journeys/sample/docs/journeys/**"];

/** journey.committed: every tracked file under a module's (or the sample's) docs/journeys/. */
export function committedProblems(root = repoRoot): Problem[] {
  const r = spawnSync("git", ["ls-files", "-z", "--", ...committedStoryboards.map((g) => `:(glob)${g}`)], { cwd: root, encoding: "utf8", env: cleanGitEnv() });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return r.stdout
    .split("\0")
    .filter(Boolean)
    .sort()
    .map((file) => ({ file, rule: "journey.committed", message: "storyboards are built, never committed (ADR 0021); git rm it, and see .dev/journeys/storyboards/ after a run" }));
}

const everything = (why: string): Selection => ({ all: why, smoke: null, journeys: new Map() });

/** The selection for `check`/`plan` arguments: `all` needs no git at all, so shallow checkouts can run it. */
export function selectionFor(args: string[], root = repoRoot, env: NodeJS.ProcessEnv = process.env): Selection {
  if (args.length > 1 || (args.length === 1 && args[0] !== "all")) {
    throw new Error(`journey-check takes only \`all\`, not ${args.join(" ")}; to run named journeys, use \`just journey-run ${args.join(" ")}\``);
  }
  if (args[0] === "all") return everything("`all` was asked for");
  const projects = journeyProjects(root);
  return selectChanged(root, { projects, read: (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : null) }, env);
}

/** The selection for `run` arguments: journey names, `smoke` (the @smoke paths), `all`, or nothing for what the changes select. */
function runSelection(args: string[], all: () => JourneyPath[]): Selection {
  if (args.length === 0) return selectionFor([]);
  if (args.includes("all")) return everything("`all` was asked for");
  const smoke = args.includes("smoke") ? "`smoke` was asked for" : null;
  args = args.filter((a) => a !== "smoke");
  const files = [...new Set(all().map((p) => p.file))];
  const journeys = new Map<string, string>();
  for (const name of args) {
    const hits = files.filter((f) => journeyOfFile(f) === name);
    if (hits.length === 0) throw new Error(`no journey named ${name}; journeys: ${[...new Set(files.map(journeyOfFile))].sort().join(", ")}`);
    for (const f of hits) journeys.set(f, `${name} was asked for`);
  }
  return { all: null, smoke, journeys };
}

/** Runs the paths, writing the storyboards from scratch; returns Playwright's exit status. */
function runPaths(paths: JourneyPath[], all: JourneyPath[]): number {
  const dev = process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev");
  for (const dir of [storyboardsDir(), failuresDir(), resultsFile()]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dev, "journeys"), { recursive: true });
  const listFile = join(dev, "journeys/test-list.txt");
  const planFile = join(dev, "journeys/plan.json");
  writeFileSync(listFile, testList(paths));
  writeFileSync(planFile, `${JSON.stringify(planOf(all, commitName()), null, 2)}\n`);
  console.log(`journeys: running ${paths.length} of ${all.length} paths`);
  const r = pnpmPlaywright(["--test-list", listFile], { JOURNEY_PLAN: planFile }, false);
  if (r.stderr) console.error(r.stderr);
  return r.status;
}

/** One shard of a sharded journey-check: `index` of `count`, from 1. */
export interface Shard {
  index: number;
  count: number;
}

/** `--shard=<i>/<n>`. */
export function parseShard(arg: string): Shard {
  const m = arg.match(/^--shard=(\d+)\/(\d+)$/);
  const index = m ? Number(m[1]) : 0;
  const count = m ? Number(m[2]) : 0;
  if (!m || count < 1 || index < 1 || index > count) throw new Error(`journey-check: ${arg}: use --shard=<i>/<n>, with 1 <= i <= n`);
  return { index, count };
}

/**
 * journey-check's arguments: `all` (for the selection), and at most one of `--shard=<i>/<n>` and `--merge`. Without
 * `--shard`, CI's matrix names the shard in the job's `env:`: `JOURNEY_SHARD=<i>` of `JOURNEY_SHARDS=<n>` (or
 * `JOURNEY_SHARD=<i>/<n>`).
 */
export function splitArgs(args: string[], env: NodeJS.ProcessEnv = {}): { args: string[]; shard: Shard | null; merge: boolean } {
  const shardArg = args.find((a) => a.startsWith("--shard"));
  const merge = args.includes("--merge");
  if (shardArg && merge) throw new Error("journey-check: give either --shard or --merge, not both");
  const named = env.JOURNEY_SHARD && !env.JOURNEY_SHARD.includes("/") && env.JOURNEY_SHARDS ? `${env.JOURNEY_SHARD}/${env.JOURNEY_SHARDS}` : env.JOURNEY_SHARD;
  const fromEnv = !shardArg && !merge && named ? `--shard=${named}` : null;
  const shard = shardArg ?? fromEnv;
  return { args: args.filter((a) => a !== shardArg && a !== "--merge"), shard: shard ? parseShard(shard) : null, merge };
}

/** The checked-in time each path took on main, in ms (`just journey-timings-gen`), for balancing the shards. */
export const timingsFile = join(repoRoot, "scripts/journeys/timings.json");

/** The timing file, or no times when it is missing or unreadable: a stale or missing file balances worse, never fails. */
export function readTimings(file = timingsFile): Record<string, number> {
  try {
    const t = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(t).filter((e): e is [string, number] => typeof e[1] === "number" && e[1] > 0));
  } catch {
    return {};
  }
}

/**
 * The timing file after a run: each path that passed, with its duration; the paths it did not pass keep their time
 * from `before`, so a partial run forgets none. Sorted by path, for a stable diff. Refuses results with no passing
 * path that has a duration: they would rewrite nothing and look like fresh data.
 */
export function timingsFrom(results: PathResult[], before: Record<string, number> = {}): Record<string, number> {
  if (!results.some((r) => r.status === "passed" && typeof r.ms === "number")) {
    throw new Error("journey-timings-gen: the results have no passing path with a duration; take them from a run on main that ran the journeys");
  }
  const t: Record<string, number> = { ...before };
  for (const r of results) if (r.status === "passed" && typeof r.ms === "number") t[r.id] = Math.round(r.ms);
  return Object.fromEntries(Object.entries(t).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * The paths of shard `index` of `count`, balanced by the paths' measured times (`ms`, the timing file; a path with no
 * time weighs the mean of those that have one): the heaviest path first onto the lightest shard (ties: the lower
 * shard, then the path id). Paths of one journey may land in different shards: the merge replays every shard through
 * the journey reporter (`mergeBlobs`), so storyboards and shared-step checks see whole journeys. The split depends
 * only on the paths and the times, never on their order, so every runner computes the same one.
 */
export function shardOf(paths: JourneyPath[], index: number, count: number, ms: Record<string, number> = {}): JourneyPath[] {
  const known = paths.map((p) => ms[pathId(p)]).filter((t): t is number => typeof t === "number");
  const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
  const weighed = paths.map((p) => ({ p, id: pathId(p), w: ms[pathId(p)] ?? mean })).sort((a, b) => b.w - a.w || (a.id < b.id ? -1 : 1));
  const load = Array.from({ length: count }, () => 0);
  const mine: JourneyPath[] = [];
  for (const { p, w } of weighed) {
    const lightest = load.indexOf(Math.min(...load));
    load[lightest] += w;
    if (lightest === index - 1) mine.push(p);
  }
  return [...mine].sort((a, b) => (pathId(a) < pathId(b) ? -1 : 1));
}

/** What a shard reports to the merge: which shard and its Playwright status. What ran comes from its results. */
export interface ShardReport {
  shard: string;
  status: number;
}

/** Where a shard writes its report, and where the merge finds each shard's files (one folder per artifact). */
const journeysDir = () => join(process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev"), "journeys");
export const shardReportFile = () => join(journeysDir(), "shard.json");
export const shardsDir = () => join(journeysDir(), "shards");

/**
 * The merge's problems: a shard that reported nothing or failed, and, from the results Playwright wrote, a selected
 * path that did not run, ran more than once or did not pass.
 */
export function mergeProblems(reports: ShardReport[], results: PathResult[], selected: JourneyPath[], count: number): Problem[] {
  const file = "scripts/journeys";
  const reported = new Set(reports.map((r) => r.shard));
  const missing = Array.from({ length: count }, (_, i) => `${i + 1}/${count}`).filter((s) => !reported.has(s))
    .map((s): Problem => ({ file, rule: "journey.shards", message: `shard ${s} reported nothing; did its job run?` }));
  const failed: Problem[] = reports.some((r) => r.status !== 0)
    ? [{ file, rule: "journey.failed", message: `a journey failed in shard ${reports.filter((r) => r.status !== 0).map((r) => r.shard).join(", ")}; its job's log names it, and the storyboards artifact has its screenshots` }]
    : [];
  const runs = new Map<string, PathResult[]>();
  for (const r of results) runs.set(r.id, [...(runs.get(r.id) ?? []), r]);
  const paths = selected.flatMap((p): Problem[] => {
    const id = pathId(p);
    const rs = runs.get(id) ?? [];
    if (rs.length === 0) return [{ file, rule: "journey.shards", message: `${id} was selected but did not run` }];
    if (rs.length > 1) return [{ file, rule: "journey.shards", message: `${id} ran ${rs.length} times` }];
    return rs[0].status === "passed" ? [] : [{ file, rule: "journey.failed", message: `${id} failed` }];
  });
  return [...missing, ...failed, ...paths];
}

/** Where a shard writes its blob report, uploaded for the merge. */
export const shardBlobFile = () => join(journeysDir(), "blob", "report.zip");

/**
 * The shards' files, put together for the merge: each shard's blob report into `blobs`, its failure screenshots under
 * `failures/shard-<i>/`. Returns the reports.
 */
function gatherShards(blobs: string): ShardReport[] {
  const reports: ShardReport[] = [];
  for (const d of [storyboardsDir(), failuresDir(), blobs]) rmSync(d, { recursive: true, force: true });
  mkdirSync(blobs, { recursive: true });
  const dirs = existsSync(shardsDir()) ? readdirSync(shardsDir()).sort() : [];
  for (const d of dirs) {
    const dir = join(shardsDir(), d);
    if (!existsSync(join(dir, "shard.json"))) continue;
    const report = JSON.parse(readFileSync(join(dir, "shard.json"), "utf8")) as ShardReport;
    reports.push(report);
    const i = report.shard.split("/")[0];
    if (existsSync(join(dir, "blob", "report.zip"))) copyFileSync(join(dir, "blob", "report.zip"), join(blobs, `shard-${i}.zip`));
    if (existsSync(join(dir, "failures"))) cpSync(join(dir, "failures"), join(failuresDir(), `shard-${i}`), { recursive: true });
  }
  return reports;
}

/** True when every path of the project is in `ran`. */
const ranAllOf = (project: string, all: JourneyPath[], ran: JourneyPath[]) => {
  const ids = new Set(ran.map(pathId));
  return all.filter((p) => p.project === project).every((p) => ids.has(pathId(p)));
};

/** journey-check's problems after a run: a failing journey, then each stale picture. Screenshots are not compared. */
export function problemsAfterRun(
  status: number, projects: JourneyProjectSpec[], all: JourneyPath[], ran: JourneyPath[], root = repoRoot, out = storyboardsDir(),
  differ?: Parameters<typeof pictureProblems>[4],
): Problem[] {
  if (status !== 0) {
    return [{ file: "scripts/journeys", rule: "journey.failed", message: "a journey failed (above); the UI no longer matches it, or it could not run. Screenshots: .dev/journeys/failures/" }];
  }
  return projects.flatMap((p) => pictureProblems(p, root, out, ranAllOf(p.name, all, ran), differ));
}

/** The projects whose mod speaks Earful's protocol: their smoke set must cover it (`journey.smoke-coverage`). */
function protocolMods(projects: JourneyProjectSpec[], root: string): { project: string; dir: string }[] {
  return projects.flatMap((p) => p.mods.filter((m) => existsSync(join(root, m.dir, "lib/protocol.js"))).map((m) => ({ project: p.name, dir: m.dir })));
}

/** Before a run that includes the smoke set: each protocol mod's project must have @smoke paths. */
export function smokeTagProblems(all: JourneyPath[], projects: JourneyProjectSpec[], root = repoRoot): Problem[] {
  return protocolMods(projects, root).flatMap((m) =>
    all.some((p) => p.project === m.project && p.tags.includes(smokeTag)) ? [] : coverageProblems({ methods: [], events: [], problems: [] }, [], m.dir));
}

/**
 * After a passing run: when it ran every @smoke path of a protocol mod's project, those paths together must cover
 * what the mod's code names (lib/coverage.ts).
 */
export function smokeCoverageProblems(all: JourneyPath[], ran: JourneyPath[], traffic: PathResult[], projects: JourneyProjectSpec[], root = repoRoot): Problem[] {
  const ranIds = new Set(ran.map(pathId));
  const byId = new Map(traffic.map((t) => [t.id, t.traffic]));
  return protocolMods(projects, root).flatMap((m) => {
    const smoke = all.filter((p) => p.project === m.project && p.tags.includes(smokeTag));
    if (smoke.length === 0 || !smoke.every((p) => ranIds.has(pathId(p)))) return [];
    return coverageProblems(requiredSet(join(root, m.dir), root), smoke.map((p) => ({ id: pathId(p), traffic: byId.get(pathId(p)) ?? null })), m.dir);
  });
}

/** The results the reporter wrote for the last run, or none. */
function readResults(): PathResult[] {
  return existsSync(resultsFile()) ? (JSON.parse(readFileSync(resultsFile(), "utf8")) as PathResult[]) : [];
}

/** Why a path ran: the reason of the part of the selection that took it. */
export function reasonFor(s: Selection, p: JourneyPath): string {
  const because = (why: string) => (why.includes(" ") ? why : `${why} changed`);
  if (s.all) return because(s.all);
  const j = s.journeys.get(p.file);
  if (j) return j === p.file ? "its journey changed" : because(j);
  return `@smoke: ${because(s.smoke ?? "")}`;
}

/** What journey-summary-report shows for a run: the selection, and each path with its result and why it ran. */
export function runSummary(s: Selection, ran: JourneyPath[], results: PathResult[], commit: string): RunSummary {
  const status = new Map(results.map((r) => [r.id, r.status]));
  return {
    selection: describeSelection(s),
    commit,
    paths: ran.map((p) => ({ id: pathId(p), reason: reasonFor(s, p), status: status.get(pathId(p)) ?? "not run" })),
  };
}

function main(mode: string | undefined, args: string[]): number {
  if (mode === "timings") return timingsGen(args);
  if (mode !== "run" && mode !== "check" && mode !== "plan") {
    console.error("usage: node scripts/journeys/run.ts run [journey…|all] | check [all] | plan [all] | timings [results.json]");
    return 2;
  }
  if (mode === "plan") {
    console.log(describeSelection(selectionFor(args)));
    return 0;
  }
  const { shard, merge } = mode === "check" ? splitArgs(args, process.env) : { shard: null, merge: false };
  if (mode === "check") args = splitArgs(args).args;
  if (mode === "check") {
    const committed = committedProblems();
    for (const p of committed) console.error(formatProblem(p));
    if (committed.length) return 1;
  }
  const why = cannotRun(process.env);
  if (why) {
    // As for every check that cannot run here: a note locally, a failure in CI (CONTRIBUTING.md, Commands).
    console.log(`journey-${mode}: ${process.env.CI ? "cannot run" : "skipped"}: ${why}`);
    return process.env.CI ? 1 : 0;
  }
  // journey-summary-report reads this run's summary only (summary.ts); a run that stops early leaves none.
  rmSync(summaryFile(), { force: true });
  mkdirSync(dirname(summaryFile()), { recursive: true });
  let cached: JourneyPath[] | null = null;
  const all = () => (cached ??= listPaths());
  const selection = mode === "run" ? runSelection(args, all) : selectionFor(args);
  console.log(describeSelection(selection));
  if (merge) return mergeRun(selection, all);
  if (shard) return shardRun(selection, all, shard);
  if (!selection.all && !selection.smoke && selection.journeys.size === 0) {
    if (mode === "check") writeFileSync(summaryFile(), `${JSON.stringify(runSummary(selection, [], [], commitName()), null, 2)}\n`);
    console.log(`journey-${mode}: nothing to run`);
    return 0;
  }
  const projects = journeyProjects(repoRoot);
  if (selection.all || selection.smoke) {
    const untagged = smokeTagProblems(all(), projects);
    for (const p of untagged) console.error(formatProblem(p));
    if (untagged.length) return 1;
  }
  const selected = pathsFor(selection, all());
  // The local stamp (stamp.ts): journey-check skips the paths that passed with the same files; never in CI.
  const useStamp = mode === "check" && !process.env.CI;
  const stampFile = join(process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev"), "journeys/passed.json");
  const before = useStamp ? stampHash(repoRoot) : "";
  const left = useStamp ? new Set(pathsToRun(selected.map(pathId), readStamp(stampFile), before)) : null;
  const paths = left ? selected.filter((p) => left.has(pathId(p))) : selected;
  if (paths.length < selected.length) {
    console.log(`journey-check: ${selected.length - paths.length} of ${selected.length} selected paths passed before with these files (.dev/journeys/passed.json); skipped`);
  }
  if (paths.length === 0) {
    console.log(`journey-${mode}: no selected path is left to run`);
    return 0;
  }
  if (mode === "run") {
    // The fixture's own check that parallel runs cannot collide; here, not in `just test`, as it starts two windows.
    const isolation = spawnSync("node", ["--test", join(configDir, "isolation-check.ts")], { cwd: repoRoot, stdio: "inherit" });
    if (isolation.status !== 0) {
      console.error("journey-run: two sandboxes started at once collided (above)");
      return 1;
    }
  }
  const status = runPaths(paths, all());
  if (mode === "run") {
    if (status !== 0) return status;
    const uncovered = smokeCoverageProblems(all(), paths, readResults(), projects);
    for (const p of uncovered) console.error(formatProblem(p));
    if (uncovered.length) return 1;
    for (const p of projects) {
      for (const problem of pictureProblems(p, repoRoot, storyboardsDir(), ranAllOf(p.name, all(), paths))) {
        const committed = join(repoRoot, problem.file);
        const made = join(picturesDir(join(storyboardsDir(), p.name)), relative(p.dir, problem.file));
        if (existsSync(made)) {
          mkdirSync(dirname(committed), { recursive: true });
          copyFileSync(made, committed);
          console.log(`journey-run: rewrote ${problem.file}; commit it`);
        } else {
          rmSync(committed);
          console.log(`journey-run: removed ${problem.file}, which no journey makes`);
        }
      }
    }
    return 0;
  }
  const results = readResults();
  writeFileSync(summaryFile(), `${JSON.stringify(runSummary(selection, paths, results, commitName()), null, 2)}\n`);
  const problems = problemsAfterRun(status, projects, all(), paths);
  if (problems.length === 0) problems.push(...smokeCoverageProblems(all(), paths, results, projects));
  for (const p of problems) console.error(formatProblem(p));
  if (problems.length) return 1;
  console.log(`journey-check: ${paths.length} paths passed`);
  if (useStamp) {
    const written = writeStampAfter(stampFile, before, stampHash(repoRoot), paths.map(pathId));
    if (!written) console.log("journey-check: files changed during the run, so no stamp: the next run runs these paths again");
  }
  return 0;
}

/**
 * `just journey-timings-gen`: rewrites the timing file from a run's results: the file given, or the `journey-results`
 * artifact of the newest successful CI run on main (through `gh`). Commit the file; it only balances the shards.
 */
function timingsGen(args: string[]): number {
  let file = args[0];
  if (!file) {
    const list = spawnSync("gh", ["run", "list", "--workflow", "ci.yml", "--branch", "main", "--event", "push", "--status", "success", "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId"], { cwd: repoRoot, encoding: "utf8" });
    const run = list.stdout.trim();
    if (list.status !== 0 || !run) {
      console.error(`journey-timings-gen: gh found no successful CI run on main: ${list.stderr.trim()}`);
      return 1;
    }
    const dir = mkdtempSync(join(tmpdir(), "hv-timings-"));
    const got = spawnSync("gh", ["run", "download", run, "-n", "journey-results", "-D", dir], { cwd: repoRoot, encoding: "utf8" });
    if (got.status !== 0) {
      console.error(`journey-timings-gen: gh could not download run ${run}'s journey-results: ${got.stderr.trim()}`);
      return 1;
    }
    file = join(dir, "results.json");
  }
  const t = timingsFrom(JSON.parse(readFileSync(file, "utf8")) as PathResult[], readTimings());
  writeFileSync(timingsFile, `${JSON.stringify(t, null, 2)}\n`);
  console.log(`journey-timings-gen: ${Object.keys(t).length} paths in ${relative(repoRoot, timingsFile)}`);
  return 0;
}

/**
 * A shard's run: its paths of the selection, reported as a blob for the merge, which runs the journey reporter and
 * the checks after a run over every shard's paths; then its report (`shard.json`).
 */
function shardRun(selection: Selection, all: () => JourneyPath[], shard: Shard): number {
  const nothing = !selection.all && !selection.smoke && selection.journeys.size === 0;
  const paths = nothing ? [] : shardOf(pathsFor(selection, all()), shard.index, shard.count, readTimings());
  const name = `${shard.index}/${shard.count}`;
  if (!nothing && (selection.all || selection.smoke)) {
    const untagged = smokeTagProblems(all(), journeyProjects(repoRoot));
    for (const p of untagged) console.error(formatProblem(p));
    if (untagged.length) return 1;
  }
  for (const f of [dirname(shardBlobFile()), failuresDir(), resultsFile()]) rmSync(f, { recursive: true, force: true });
  let status = 0;
  if (paths.length) {
    const listFile = join(journeysDir(), "test-list.txt");
    mkdirSync(journeysDir(), { recursive: true });
    writeFileSync(listFile, testList(paths));
    console.log(`journeys: shard ${name} runs ${paths.length} of ${all().length} paths`);
    const r = runBlob(config, listFile, shardBlobFile());
    console.log(r.output);
    status = r.status;
  }
  mkdirSync(dirname(shardReportFile()), { recursive: true });
  const report: ShardReport = { shard: name, status };
  writeFileSync(shardReportFile(), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`journey-check: shard ${name}: ${paths.length ? `${paths.length} paths ${status ? "failed" : "passed"}` : "nothing to run"}`);
  return status ? 1 : 0;
}

/**
 * The merge of the shards: every shard's blob replayed through the journey reporter (storyboards, the shared-step
 * checks, results), then the same checks after a run, and the same summary, as an unsharded journey-check.
 */
function mergeRun(selection: Selection, all: () => JourneyPath[]): number {
  const blobs = join(journeysDir(), "blobs");
  const reports = gatherShards(blobs);
  // The count CI's matrix runs (JOURNEY_SHARDS, which a test keeps equal to the matrix), so a shard that never
  // reported is named.
  const count = Number(process.env.JOURNEY_SHARDS) || (reports.length ? Number(reports[0].shard.split("/")[1]) : 1);
  const nothing = !selection.all && !selection.smoke && selection.journeys.size === 0;
  const selected = nothing ? [] : pathsFor(selection, all());
  rmSync(resultsFile(), { force: true });
  let status = 0;
  if (readdirSync(blobs).length) {
    const planFile = join(journeysDir(), "plan.json");
    writeFileSync(planFile, `${JSON.stringify(planOf(all(), commitName()), null, 2)}\n`);
    const r = mergeBlobs(config, blobs, { JOURNEY_PLAN: planFile });
    console.log(r.output);
    status = r.status;
  }
  const results = readResults();
  writeFileSync(summaryFile(), `${JSON.stringify(runSummary(selection, selected, results, commitName()), null, 2)}\n`);
  const projects = journeyProjects(repoRoot);
  const problems = mergeProblems(reports, results, selected, count);
  if (problems.length === 0 && selected.length) {
    problems.push(...problemsAfterRun(status, projects, all(), selected));
    if (problems.length === 0) problems.push(...smokeCoverageProblems(all(), selected, results, projects));
  }
  for (const p of problems) console.error(formatProblem(p));
  if (problems.length) return 1;
  console.log(`journey-check: ${selected.length} paths passed in ${count} shards`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv[2], process.argv.slice(3)));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
