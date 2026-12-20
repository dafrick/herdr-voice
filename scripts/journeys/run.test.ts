import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanGitEnv, makeTree, writeTree } from "../lib/fixture.ts";
import { repoRoot } from "../lib/repo.ts";
import { cannotRun, committedProblems, demoProblem, mergeProblems, parseListing, parseShard, pathId, pathsFor, planOf, problemsAfterRun, runSummary, selectionFor, shardOf, smokeCoverageProblems, smokeTagProblems, splitArgs, testList } from "./run.ts";
import type { JourneyPath } from "./run.ts";

test("journeys need Linux and the dev shell; elsewhere journey-check says why", () => {
  assert.match(cannotRun({}, "darwin")!, /Linux only/);
  assert.match(cannotRun({ PATH: process.env.PATH }, "linux")!, /EARFUL_JOURNEY_VK_ICD/);
  assert.match(cannotRun({ EARFUL_JOURNEY_VK_ICD: "/x.json", PATH: "/nonexistent" }, "linux")!, /herdr-app not found/);
});

const project = { name: "m", testDir: "modules/m/tests/journeys", demo: "modules/m/docs/demo.gif", mods: [] };
const path = (file: string, title: string, tags: string[] = []): JourneyPath => ({ project: "m", file: `modules/m/tests/journeys/${file}`, titles: ["J", title], tags });
const all = [path("a.journey.ts", "One", ["@smoke"]), path("a.journey.ts", "Two"), path("b.journey.ts", "Three")];

test("the demo GIF: not committed, out of date beyond the tolerance, or left over when no journey made one", () => {
  const dir = makeTree({});
  const [committed, fresh] = [join(dir, "committed.gif"), join(dir, "fresh.gif")];
  const same = () => null;
  const off = () => "frame 2 differs beyond the screenshot tolerance";
  assert.equal(demoProblem(project, committed, fresh, true, same), null);
  writeFileSync(fresh, "gif");
  assert.match(demoProblem(project, committed, fresh, true, same)!.message, /is not committed/);
  writeFileSync(committed, "gif");
  assert.equal(demoProblem(project, committed, fresh, true, same), null);
  assert.match(demoProblem(project, committed, fresh, true, off)!.message, /is out of date: frame 2 differs/);
  assert.equal(demoProblem(project, committed, fresh, true, off)!.file, "modules/m/docs/demo.gif");
  const none = join(dir, "none.gif");
  assert.match(demoProblem(project, committed, none, true, same)!.message, /is left over/);
  // A run of some paths says nothing about a demo it did not run.
  assert.equal(demoProblem(project, committed, none, false, same), null);
});

test("journey-check fails on a failing journey and a stale demo GIF, never on pictures that moved", () => {
  const root = makeTree({
    // A committed storyboard whose screenshot no longer matches: no longer compared.
    "modules/m/docs/journeys/a/step.png": "old pixels",
    "modules/m/docs/demo.gif": "gif",
  });
  const out = makeTree({ "m/demo.gif": "gif", "m/a/step.png": "moved pixels" });
  assert.deepEqual(problemsAfterRun(0, [project], all, all, root, out, () => null), []);
  assert.deepEqual(problemsAfterRun(1, [project], all, all, root, out, () => null).map((p) => p.rule), ["journey.failed"]);
  assert.deepEqual(problemsAfterRun(0, [project], all, all, root, out, () => "frame 1 differs").map((p) => p.rule), ["journey.demo"]);
});

test("the paths of a selection: everything, the @smoke paths, journey files, or their union", () => {
  const ids = (s: Parameters<typeof pathsFor>[0]) => pathsFor(s, all).map((p) => p.titles[1]);
  assert.deepEqual(ids({ all: "x", smoke: null, journeys: new Map() }), ["One", "Two", "Three"]);
  assert.deepEqual(ids({ all: null, smoke: "x", journeys: new Map() }), ["One"]);
  assert.deepEqual(ids({ all: null, smoke: "x", journeys: new Map([["modules/m/tests/journeys/b.journey.ts", "x"]]) }), ["One", "Three"]);
});

test("the test list names each path by project, file and titles; the plan counts each journey's paths", () => {
  assert.equal(testList([all[0]]), "[m] › ../../modules/m/tests/journeys/a.journey.ts › J › One\n");
  assert.throws(() => testList([path("a.journey.ts", "A > B")]), /cannot hold/);
  assert.deepEqual(planOf(all, "abc").totals, { m: { a: 2, b: 1 } });
});

test("Playwright's listing becomes paths, with the tags of each test", () => {
  const json = JSON.stringify({
    suites: [{
      title: "../../modules/m/tests/journeys/a.journey.ts",
      specs: [],
      suites: [{ title: "J", specs: [{ title: "One", file: "../../modules/m/tests/journeys/a.journey.ts", tags: ["smoke"], tests: [{ projectName: "m" }] }] }],
    }],
  });
  assert.deepEqual(parseListing(json), [{ project: "m", file: "modules/m/tests/journeys/a.journey.ts", titles: ["J", "One"], tags: ["@smoke"] }]);
});

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "ignore", env: cleanGitEnv() });
}

test("`check all` needs no merge base and no history: it plans in a shallow checkout in CI; without `all` it fails there", () => {
  // A repo with these scripts, main at its first commit and a branch one commit ahead.
  const origin = makeTree({ "README.md": "x\n", "modules/m/tests/journeys/a.journey.ts": "" });
  cpSync(join(repoRoot, "scripts"), join(origin, "scripts"), { recursive: true });
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "first");
  git(origin, "checkout", "-q", "-b", "release");
  writeTree(origin, { "modules/m/mod/a.js": "a\n" });
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "second");
  const shallow = makeTree({});
  git(shallow, "clone", "-q", "--depth", "1", "--branch", "release", `file://${origin}`, ".");
  git(shallow, "fetch", "-q", "--depth", "1", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const plan = (...args: string[]) => spawnSync("node", ["scripts/journeys/run.ts", "plan", ...args], { cwd: shallow, encoding: "utf8", env: { ...cleanGitEnv(), CI: "true" } });
  const all = plan("all");
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /every journey \(`all` was asked for\)/);
  const selected = plan();
  assert.equal(selected.status, 1);
  assert.match(selected.stderr, /cannot find the merge base/);
});

test("the smoke set: no @smoke path fails before a run; after a run of every @smoke path, their traffic must cover the mod", () => {
  const root = makeTree({
    "modules/m/mod/lib/protocol.js": 'export const METHODS = {\n  "hello": {},\n  "config.set": {},\n};\n\nexport const EVENT_TOPICS = {\n  "event.state": "state",\n};\n',
    "modules/m/mod/main.js": 'c.call("hello"); c.call("config.set"); c.on(EVENT["event.state"], f);\n',
  });
  const projects = [{ ...project, mods: [{ name: "m", dir: "modules/m/mod" }] }];
  assert.deepEqual(smokeTagProblems(all, projects, root), []);
  assert.match(smokeTagProblems(all.map((p) => ({ ...p, tags: [] })), projects, root)[0].message, /no journey path is tagged @smoke/);
  const id = "m › modules/m/tests/journeys/a.journey.ts › J › One";
  const covered = [{ id, status: "passed" as const, tags: ["@smoke"], traffic: { methods: ["config.set", "hello"], events: ["event.state"] } }];
  assert.deepEqual(smokeCoverageProblems(all, all, covered, projects, root), []);
  const partly = [{ id, status: "passed" as const, tags: ["@smoke"], traffic: { methods: ["hello"], events: ["event.state"] } }];
  assert.match(smokeCoverageProblems(all, all, partly, projects, root)[0].message, /do not use config\.set/);
  // A run without every @smoke path says nothing about coverage.
  assert.deepEqual(smokeCoverageProblems(all, [all[2]], partly, projects, root), []);
});

test("the run's summary: each path that ran, its result (failed, or not run when the run stopped first) and why it ran", () => {
  const b = "modules/m/tests/journeys/b.journey.ts";
  const s = { all: null, smoke: "modules/earful/src/x.rs", journeys: new Map([[b, b]]) };
  const results = [{ id: "m › modules/m/tests/journeys/a.journey.ts › J › One", status: "failed" as const, tags: ["@smoke"], traffic: null }];
  const summary = runSummary(s, [all[0], all[2]], results, "abc");
  assert.deepEqual(summary.paths.map((p) => [p.status, p.reason]), [["failed", "@smoke: modules/earful/src/x.rs changed"], ["not run", "its journey changed"]]);
  assert.match(summary.selection, /the @smoke paths/);
  const everything = runSummary({ all: "`all` was asked for", smoke: null, journeys: new Map() }, [all[1]], [], "abc");
  assert.equal(everything.paths[0].reason, "`all` was asked for");
});

test("journey.committed: a tracked file under a docs/journeys/ fails; an untracked one, ignored, or the demo GIF does not", () => {
  const root = makeTree({
    "modules/m/docs/demo.gif": "gif",
    "modules/m/docs/journeys/a.html": "storyboard",
    "scripts/journeys/sample/docs/journeys/index.html": "storyboard",
    "docs/journeys-plan.md": "a doc",
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env: cleanGitEnv() });
  git("init", "-q", "-b", "main");
  git("add", "modules/m/docs/demo.gif", "docs/journeys-plan.md");
  assert.deepEqual(committedProblems(root), []);
  git("add", "-f", "modules/m/docs/journeys/a.html", "scripts/journeys/sample/docs/journeys/index.html");
  const problems = committedProblems(root);
  assert.deepEqual(problems.map((p) => [p.file, p.rule]), [
    ["modules/m/docs/journeys/a.html", "journey.committed"],
    ["scripts/journeys/sample/docs/journeys/index.html", "journey.committed"],
  ]);
  assert.match(problems[0].message, /storyboards are built, never committed \(ADR 0021\)/);
});

test("the repo commits no storyboards", () => {
  assert.deepEqual(committedProblems(repoRoot), []);
});

test("journey-check takes `all` or nothing; any other argument is refused, not ignored", () => {
  assert.equal(selectionFor(["all"]).all, "`all` was asked for");
  assert.throws(() => selectionFor(["dictate"]), /journey-check takes only `all`.*just journey-run dictate/);
  assert.throws(() => selectionFor(["all", "smoke"]), /journey-check takes only `all`/);
});

test("Playwright itself never runs a real-audio journey, even for `all`", async () => {
  const config = (await import("./playwright.config.ts")).default;
  assert.equal(config.testMatch, "**/*.journey.ts");
  assert.equal(config.testIgnore, "**/*.real.journey.ts");
});

/** n paths of one journey file. */
const journey = (file: string, n: number) => Array.from({ length: n }, (_, i) => path(file, `P${i}`));

test("shards: whole journeys, the biggest first onto the lightest shard, the same split on every runner", () => {
  const paths = [...journey("setup.journey.ts", 21), ...journey("settings.journey.ts", 15), ...journey("slot.journey.ts", 8), ...journey("limits.journey.ts", 7), ...journey("demo.journey.ts", 1)];
  const shards = [1, 2, 3, 4].map((i) => shardOf(paths, i, 4));
  // Every path in exactly one shard.
  assert.deepEqual(shards.flat().map(pathId).sort(), paths.map(pathId).sort());
  // A journey never splits: its storyboard and its shared-step check need all its paths in one run.
  for (const s of shards) for (const file of new Set(s.map((p) => p.file))) assert.equal(s.filter((p) => p.file === file).length, paths.filter((p) => p.file === file).length);
  assert.deepEqual(shards.map((s) => s.length), [21, 15, 8, 8]);
  assert.deepEqual(shardOf([...paths].reverse(), 3, 4).map(pathId), shards[2].map(pathId), "the order of the listing does not matter");
});

test("journey-check takes --shard=i/n and --merge besides `all`, and refuses anything else", () => {
  assert.deepEqual(parseShard("--shard=2/4"), { index: 2, count: 4 });
  for (const bad of ["--shard=0/4", "--shard=5/4", "--shard=x", "--shard=1/0"]) assert.throws(() => parseShard(bad), /--shard=<i>\/<n>/, bad);
  assert.deepEqual(splitArgs(["all", "--shard=1/2"]), { args: ["all"], shard: { index: 1, count: 2 }, merge: false });
  assert.deepEqual(splitArgs(["--merge"]), { args: [], shard: null, merge: true });
  assert.throws(() => splitArgs(["--merge", "--shard=1/2"]), /either --shard or --merge/);
  // CI's matrix passes the shard in the job's env, as a workflow's values never go inline into `run:`.
  assert.deepEqual(splitArgs([], { JOURNEY_SHARD: "3/4" }).shard, { index: 3, count: 4 });
  assert.deepEqual(splitArgs(["--shard=1/4"], { JOURNEY_SHARD: "3/4" }).shard, { index: 1, count: 4 });
});

test("merging shards: every selected path ran in a shard that passed, and every shard reported", () => {
  const ids = all.map(pathId);
  const ok = [{ shard: "1/2", status: 0, ran: ids.slice(0, 2) }, { shard: "2/2", status: 0, ran: ids.slice(2) }];
  assert.deepEqual(mergeProblems(ok, all, 2), []);
  const failed = mergeProblems([ok[0], { ...ok[1], status: 1 }], all, 2).map((p) => p.rule);
  assert.deepEqual(failed, ["journey.failed"]);
  const missing = mergeProblems([ok[0]], all, 2).map((p) => `${p.rule}: ${p.message}`);
  assert.equal(missing.length, 2);
  assert.match(missing[0], /journey.shards: shard 2\/2 reported nothing/);
  assert.match(missing[1], /journey.shards: .*Three.* ran in no shard/);
});
