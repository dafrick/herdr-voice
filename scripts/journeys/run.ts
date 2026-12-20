// `just journey-run` and `just journey-check` (ADR 0021, storyboards-as-artifacts designs 4, 7 and 8). Run through
// scripts/dev.ts, so herdr-app's files stay under .dev/ (design 2i).
//
//   node scripts/journeys/run.ts run [journey…|smoke|all]  run the named journeys, the @smoke paths, or by default
//                                                    what the changes select;
//                                                    write their storyboards to .dev/journeys/storyboards/, and
//                                                    rewrite a module's docs/demo.gif when its demo changed
//   node scripts/journeys/run.ts check [all]         run the selected journeys and fail when one fails, a demo
//                                                    GIF is stale or the smoke set misses a call; `all` runs every
//                                                    journey and needs no git history. Locally it skips the paths
//                                                    that passed with the same files (stamp.ts).
//   node scripts/journeys/run.ts check [all] --shard=<i>/<n>   CI: run shard i of n of the selection, whole journeys
//                                                    balanced by their number of paths, and write its report
//   node scripts/journeys/run.ts check [all] --merge  CI: merge the shards' reports and storyboards from
//                                                    .dev/journeys/shards/, then check the demo GIF and the smoke
//                                                    coverage and write the summary, as an unsharded check does
//   node scripts/journeys/run.ts plan [all]          print the selection and run nothing
//
// Journeys pass or fail as tests: their pictures are never compared with committed ones, except the demo GIF.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { formatProblem, repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { cleanGitEnv } from "../lib/tools.ts";
import { gifDifference } from "./lib/output.ts";
import { failuresDir, journeyProjects, storyboardsDir } from "./lib/projects.ts";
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

function pnpmPlaywright(args: string[], env: Record<string, string>, capture: boolean): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("pnpm", ["exec", "playwright", "test", "-c", config, ...args], {
    cwd: repoRoot,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", ...env },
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

/** Where a run writes a project's demo GIF; run.ts compares it with the committed `docs/demo.gif`. */
export const freshDemo = (p: JourneyProjectSpec, out = storyboardsDir()) => join(out, p.name, "demo.gif");

/**
 * The problem with a project's demo GIF after a passing run, or null. `ranAll` says every path of the project ran,
 * so a committed GIF without a demo journey is left over.
 */
export function demoProblem(
  project: JourneyProjectSpec, committed: string, fresh: string, ranAll: boolean, differ: (a: string, b: string) => string | null = gifDifference,
): Problem | null {
  const fix = "run `just journey-run demo` and commit docs/demo.gif";
  if (existsSync(fresh)) {
    if (!existsSync(committed)) return { file: project.demo, rule: "journey.demo", message: `the demo GIF is not committed; ${fix}` };
    const why = differ(committed, fresh);
    return why ? { file: project.demo, rule: "journey.demo", message: `the demo GIF is out of date: ${why}; ${fix}` } : null;
  }
  if (ranAll && existsSync(committed)) return { file: project.demo, rule: "journey.demo", message: "the demo GIF is left over: no journey is the demo; delete it" };
  return null;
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
 * `--shard`, `JOURNEY_SHARD=<i>/<n>` names the shard (CI's matrix sets it in the job's `env:`).
 */
export function splitArgs(args: string[], env: NodeJS.ProcessEnv = {}): { args: string[]; shard: Shard | null; merge: boolean } {
  const shardArg = args.find((a) => a.startsWith("--shard"));
  const merge = args.includes("--merge");
  if (shardArg && merge) throw new Error("journey-check: give either --shard or --merge, not both");
  const fromEnv = !shardArg && !merge && env.JOURNEY_SHARD ? `--shard=${env.JOURNEY_SHARD}` : null;
  const shard = shardArg ?? fromEnv;
  return { args: args.filter((a) => a !== shardArg && a !== "--merge"), shard: shard ? parseShard(shard) : null, merge };
}

/**
 * The paths of shard `index` of `count`: whole journeys, so each journey's storyboard and its check that shared steps
 * look the same see all its paths; the biggest journey first onto the shard with the fewest paths so far (ties: the
 * lower shard). The split depends only on the paths, never on their order, so every runner computes the same one.
 */
export function shardOf(paths: JourneyPath[], index: number, count: number): JourneyPath[] {
  const byJourney = new Map<string, JourneyPath[]>();
  for (const p of paths) {
    const key = `${p.project} › ${p.file}`;
    byJourney.set(key, [...(byJourney.get(key) ?? []), p]);
  }
  const journeys = [...byJourney].sort(([a, pa], [b, pb]) => pb.length - pa.length || (a < b ? -1 : 1));
  const load = Array.from({ length: count }, () => 0);
  const mine: JourneyPath[] = [];
  for (const [, ps] of journeys) {
    const lightest = load.indexOf(Math.min(...load));
    load[lightest] += ps.length;
    if (lightest === index - 1) mine.push(...ps);
  }
  return [...mine].sort((a, b) => (pathId(a) < pathId(b) ? -1 : 1));
}

/** What a shard reports to the merge: which shard, its Playwright status, and the paths it ran. */
export interface ShardReport {
  shard: string;
  status: number;
  ran: string[];
}

/** Where a shard writes its report, and where the merge finds each shard's files (one folder per artifact). */
const journeysDir = () => join(process.env.HERDR_VOICE_DEV_DIR || join(repoRoot, ".dev"), "journeys");
export const shardReportFile = () => join(journeysDir(), "shard.json");
export const shardsDir = () => join(journeysDir(), "shards");

/** The merge's problems: a shard that reported nothing, one that failed, a selected path that ran in none. */
export function mergeProblems(reports: ShardReport[], selected: JourneyPath[], count: number): Problem[] {
  const file = "scripts/journeys";
  const reported = new Set(reports.map((r) => r.shard));
  const missing = Array.from({ length: count }, (_, i) => `${i + 1}/${count}`).filter((s) => !reported.has(s))
    .map((s): Problem => ({ file, rule: "journey.shards", message: `shard ${s} reported nothing; did its job run?` }));
  const failed: Problem[] = reports.some((r) => r.status !== 0)
    ? [{ file, rule: "journey.failed", message: `a journey failed in shard ${reports.filter((r) => r.status !== 0).map((r) => r.shard).join(", ")}; its job's log names it, and the storyboards artifact has its screenshots` }]
    : [];
  const ran = new Set(reports.flatMap((r) => r.ran));
  const notRan = selected.filter((p) => !ran.has(pathId(p)))
    .map((p): Problem => ({ file, rule: "journey.shards", message: `${pathId(p)} was selected but ran in no shard` }));
  return [...missing, ...failed, ...notRan];
}

/**
 * The shards' files, put together for the checks after a run: their results in `resultsFile`, each shard's
 * storyboards under `storyboards/shard-<i>/`, each project's demo GIF where an unsharded run writes it, and a top
 * index that links the shards' own. Returns the reports.
 */
function gatherShards(): ShardReport[] {
  const reports: ShardReport[] = [];
  const results: PathResult[] = [];
  const top = storyboardsDir();
  for (const d of [top, failuresDir()]) rmSync(d, { recursive: true, force: true });
  mkdirSync(top, { recursive: true });
  const dirs = existsSync(shardsDir()) ? readdirSync(shardsDir()).sort() : [];
  for (const d of dirs) {
    const dir = join(shardsDir(), d);
    if (!existsSync(join(dir, "shard.json"))) continue;
    const report = JSON.parse(readFileSync(join(dir, "shard.json"), "utf8")) as ShardReport;
    reports.push(report);
    if (existsSync(join(dir, "results.json"))) results.push(...(JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as PathResult[]));
    const name = `shard-${report.shard.split("/")[0]}`;
    if (existsSync(join(dir, "failures"))) cpSync(join(dir, "failures"), join(failuresDir(), name), { recursive: true });
    const boards = join(dir, "storyboards");
    if (!existsSync(boards)) continue;
    cpSync(boards, join(top, name), { recursive: true });
    for (const project of readdirSync(boards)) {
      const gif = join(boards, project, "demo.gif");
      if (existsSync(gif)) {
        mkdirSync(join(top, project), { recursive: true });
        copyFileSync(gif, join(top, project, "demo.gif"));
      }
    }
  }
  writeFileSync(resultsFile(), `${JSON.stringify(results, null, 2)}\n`);
  const links = reports.map((r) => `<li><a href="shard-${r.shard.split("/")[0]}/index.html">shard ${r.shard}</a>: ${r.ran.length} paths${r.status ? ", failed" : ""}</li>`);
  writeFileSync(join(top, "index.html"), `<!doctype html>\n<meta charset="utf-8">\n<title>Journeys</title>\n<h1>Journeys, by shard</h1>\n<ul>\n${links.join("\n")}\n</ul>\n`);
  return reports;
}

/** True when every path of the project is in `ran`. */
const ranAllOf = (project: string, all: JourneyPath[], ran: JourneyPath[]) => {
  const ids = new Set(ran.map(pathId));
  return all.filter((p) => p.project === project).every((p) => ids.has(pathId(p)));
};

/** journey-check's problems after a run: a failing journey, then each stale demo GIF. Pictures are not compared. */
export function problemsAfterRun(
  status: number, projects: JourneyProjectSpec[], all: JourneyPath[], ran: JourneyPath[], root = repoRoot, out = storyboardsDir(),
  differ?: (a: string, b: string) => string | null,
): Problem[] {
  if (status !== 0) {
    return [{ file: "scripts/journeys", rule: "journey.failed", message: "a journey failed (above); the UI no longer matches it, or it could not run. Screenshots: .dev/journeys/failures/" }];
  }
  return projects.flatMap((p) => [demoProblem(p, join(root, p.demo), freshDemo(p, out), ranAllOf(p.name, all, ran), differ)].filter((x) => x !== null));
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
  if (mode !== "run" && mode !== "check" && mode !== "plan") {
    console.error("usage: node scripts/journeys/run.ts run [journey…|all] | check [all] | plan [all]");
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
      const committed = join(repoRoot, p.demo);
      const problem = demoProblem(p, committed, freshDemo(p), ranAllOf(p.name, all(), paths));
      if (!problem) continue;
      if (existsSync(freshDemo(p))) {
        mkdirSync(dirname(committed), { recursive: true });
        copyFileSync(freshDemo(p), committed);
        console.log(`journey-run: rewrote ${p.demo}; commit it`);
      } else {
        rmSync(committed);
        console.log(`journey-run: removed ${p.demo}, which no journey makes`);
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

/** A shard's run: its part of the selection, then its report for the merge; the merge job does the checks after it. */
function shardRun(selection: Selection, all: () => JourneyPath[], shard: Shard): number {
  const nothing = !selection.all && !selection.smoke && selection.journeys.size === 0;
  const paths = nothing ? [] : shardOf(pathsFor(selection, all()), shard.index, shard.count);
  const name = `${shard.index}/${shard.count}`;
  if (!nothing && (selection.all || selection.smoke)) {
    const untagged = smokeTagProblems(all(), journeyProjects(repoRoot));
    for (const p of untagged) console.error(formatProblem(p));
    if (untagged.length) return 1;
  }
  const status = paths.length ? runPaths(paths, all()) : 0;
  mkdirSync(dirname(shardReportFile()), { recursive: true });
  const report: ShardReport = { shard: name, status, ran: paths.map(pathId) };
  writeFileSync(shardReportFile(), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`journey-check: shard ${name}: ${paths.length ? `${paths.length} paths ${status ? "failed" : "passed"}` : "nothing to run"}`);
  return status ? 1 : 0;
}

/** The merge of the shards: the same checks after a run, and the same summary, as an unsharded journey-check. */
function mergeRun(selection: Selection, all: () => JourneyPath[]): number {
  const reports = gatherShards();
  const count = reports.length ? Number(reports[0].shard.split("/")[1]) : 1;
  const nothing = !selection.all && !selection.smoke && selection.journeys.size === 0;
  const selected = nothing ? [] : pathsFor(selection, all());
  const results = readResults();
  writeFileSync(summaryFile(), `${JSON.stringify(runSummary(selection, selected, results, commitName()), null, 2)}\n`);
  const projects = journeyProjects(repoRoot);
  const problems = mergeProblems(reports, selected, count);
  if (problems.length === 0 && selected.length) {
    problems.push(...problemsAfterRun(0, projects, all(), selected));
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
