import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanGitEnv, makeTree, writeTree } from "../lib/fixture.ts";
import { repoRoot } from "../lib/repo.ts";
import { cannotRun, committedProblems, mergeProblems, pictureKind, pictureProblems, parseListing, parseShard, pathId, pathsFor, planOf, problemsAfterRun, runSummary, selectionFor, shardOf, smokeCoverageProblems, smokeTagProblems, splitArgs, testList, timingsFrom } from "./run.ts";
import type { JourneyPath } from "./run.ts";

test("journeys need Linux and the dev shell; elsewhere journey-check says why", () => {
  assert.match(cannotRun({}, "darwin")!, /Linux only/);
  assert.match(cannotRun({ PATH: process.env.PATH }, "linux")!, /EARFUL_JOURNEY_VK_ICD/);
  assert.match(cannotRun({ EARFUL_JOURNEY_VK_ICD: "/x.json", PATH: "/nonexistent" }, "linux")!, /herdr-app not found/);
});

const project = { name: "m", testDir: "modules/m/tests/journeys", dir: "modules/m", mods: [] };
const path = (file: string, title: string, tags: string[] = []): JourneyPath => ({ project: "m", file: `modules/m/tests/journeys/${file}`, titles: ["J", title], tags });
const all = [path("a.journey.ts", "One", ["@smoke"]), path("a.journey.ts", "Two"), path("b.journey.ts", "Three")];

test("pictures: not committed, out of date beyond the tolerance, or a docs/ file left over when no journey made it", () => {
  const same = () => null;
  const off = () => "frame 2 differs beyond the screenshot tolerance";
  const root = makeTree({ "modules/m/README.md": "" });
  const out = makeTree({ "m/pictures/docs/demo.gif": "gif", "m/pictures/preview.png": "png" });
  const rules = (ps: { file: string; message: string }[]) => ps.map((p) => `${p.file}: ${p.message.split(";")[0]}`);
  assert.deepEqual(rules(pictureProblems(project, root, out, true, same)), [
    "modules/m/docs/demo.gif: the picture is not committed",
    "modules/m/preview.png: the picture is not committed",
  ]);
  writeTree(root, { "modules/m/docs/demo.gif": "gif", "modules/m/preview.png": "png", "modules/m/docs/old.png": "png" });
  assert.deepEqual(rules(pictureProblems(project, root, out, true, same)), ["modules/m/docs/old.png: the picture is left over: no journey makes it"]);
  // A run of some paths says nothing about pictures it did not make.
  assert.deepEqual(pictureProblems(project, root, out, false, same), []);
  const kinds: string[] = [];
  assert.deepEqual(rules(pictureProblems(project, root, out, false, (kind) => (kinds.push(kind), off()))), [
    "modules/m/docs/demo.gif: the picture is out of date: frame 2 differs beyond the screenshot tolerance",
    "modules/m/preview.png: the picture is out of date: frame 2 differs beyond the screenshot tolerance",
  ]);
  assert.deepEqual(kinds, ["gif", "still"]);
});

test("a picture's kind comes from its bytes: an acTL chunk before the image data makes a PNG animated", () => {
  const dir = makeTree({});
  const png = (name: string, chunks: string) => {
    writeFileSync(join(dir, name), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(chunks)]));
    return join(dir, name);
  };
  assert.equal(pictureKind(png("a.png", "IHDR....acTL....IDAT")), "apng");
  assert.equal(pictureKind(png("s.png", "IHDR....IDAT....acTL")), "still");
  assert.equal(pictureKind(png("p.png", "IHDR....IDAT")), "still");
  assert.equal(pictureKind(join(dir, "x.gif")), "gif");
});

test("journey-check fails on a failing journey and a stale picture, never on screenshots that moved", () => {
  const root = makeTree({
    // A committed storyboard whose screenshot no longer matches: no longer compared.
    "modules/m/docs/journeys/a/step.png": "old pixels",
    "modules/m/docs/demo.gif": "gif",
  });
  const out = makeTree({ "m/pictures/docs/demo.gif": "gif", "m/a/step.png": "moved pixels" });
  assert.deepEqual(problemsAfterRun(0, [project], all, all.slice(0, 1), root, out, () => null), []);
  assert.deepEqual(problemsAfterRun(1, [project], all, all, root, out, () => null).map((p) => p.rule), ["journey.failed"]);
  assert.deepEqual(problemsAfterRun(0, [project], all, all.slice(0, 1), root, out, () => "frame 1 differs").map((p) => p.rule), ["journey.picture"]);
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

test("shards: paths, balanced by their measured time, the same split on every runner", () => {
  const paths = [...journey("setup.journey.ts", 21), ...journey("settings.journey.ts", 15), ...journey("slot.journey.ts", 8), ...journey("limits.journey.ts", 7), ...journey("demo.journey.ts", 1)];
  // Measured: setup's paths are quick, settings' slow; the demo journey has no time yet (the mean).
  const ms: Record<string, number> = {};
  for (const p of paths) if (!p.file.includes("demo")) ms[pathId(p)] = p.file.includes("settings") ? 40_000 : p.file.includes("setup") ? 10_000 : 20_000;
  const weight = (s: JourneyPath[]) => s.reduce((a, p) => a + (ms[pathId(p)] ?? 0), 0);
  const shards = [1, 2, 3, 4, 5, 6].map((i) => shardOf(paths, i, 6, ms));
  // Every path in exactly one shard.
  assert.deepEqual(shards.flat().map(pathId).sort(), paths.map(pathId).sort());
  // A journey may split now (the merge replays every shard through the reporter): settings' 600 s spread out.
  assert.ok(shards.filter((s) => s.some((p) => p.file.includes("settings"))).length > 1);
  // Balanced: no shard is more than one path's time above the mean (1110 s / 6 = 185 s).
  const mean = weight(paths) / 6;
  for (const s of shards) assert.ok(weight(s) <= mean + 40_000, `${weight(s)} ms`);
  assert.deepEqual(shardOf([...paths].reverse(), 3, 6, ms).map(pathId), shards[2].map(pathId), "the order of the listing does not matter");
  // With no times at all (or a stale file naming none of them), each path weighs the same.
  assert.deepEqual([1, 2, 3, 4].map((i) => shardOf(paths, i, 4, {}).length), [13, 13, 13, 13]);
});

test("the timing file: each path's duration from a run's passing results", () => {
  const results = [
    { id: "a", status: "passed" as const, tags: [], traffic: null, ms: 1234.5 },
    { id: "b", status: "failed" as const, tags: [], traffic: null, ms: 99 },
    { id: "c", status: "passed" as const, tags: [], traffic: null },
  ];
  // Kept from before: paths this run did not pass, so a partial run never forgets a time.
  assert.deepEqual(timingsFrom(results, { b: 5000, a: 1 }), { a: 1235, b: 5000 });
  // A run with no passing path that has a duration (none ran, or results from before durations) is refused, not
  // written as "no change".
  for (const none of [[], results.slice(1)]) assert.throws(() => timingsFrom(none, { a: 1 }), /no passing path with a duration/);
});

test("ci.yml: a push to main runs every journey, sharded, and the merge checks all of them", () => {
  const ci = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
  const job = (name: string) => ci.slice(ci.indexOf(`\n  ${name}:\n`), ci.indexOf("\n\n  ", ci.indexOf(`\n  ${name}:\n`) + 1));
  const steps = (text: string, recipe: string) => [...text.matchAll(new RegExp(`if: (.*)\\n\\s+run: nix develop -c just ${recipe}(.*)`, "g"))].map((m) => `${m[1]} -> ${recipe}${m[2]}`);
  assert.deepEqual(steps(job("journey-shard"), "journey-check"), ["github.event_name == 'push' -> journey-check all", "github.event_name != 'push' -> journey-check"]);
  assert.deepEqual(steps(job("journeys"), "journey-shards-report"), ["github.event_name == 'push' -> journey-shards-report all", "github.event_name != 'push' -> journey-shards-report"]);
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

test("merging shards: every selected path passed exactly once, in a shard that reported", () => {
  const ids = all.map(pathId);
  const result = (id: string, status: "passed" | "failed" = "passed") => ({ id, status, tags: [], traffic: null });
  const reports = [{ shard: "1/2", status: 0 }, { shard: "2/2", status: 0 }];
  const ran = ids.map((id) => result(id));
  const messages = (ps: { rule: string; message: string }[]) => ps.map((p) => `${p.rule}: ${p.message}`);
  assert.deepEqual(mergeProblems(reports, ran, all, 2), []);
  assert.deepEqual(mergeProblems([reports[0], { ...reports[1], status: 1 }], ran, all, 2).map((p) => p.rule), ["journey.failed"]);
  const missing = messages(mergeProblems([reports[0]], ran, all, 2));
  assert.equal(missing.length, 1);
  assert.match(missing[0], /journey.shards: shard 2\/2 reported nothing/);
  // Results, not assignments: a path Playwright never ran, one it ran twice, and one that did not pass.
  const notRun = messages(mergeProblems(reports, ran.slice(0, 2), all, 2));
  assert.match(notRun.join("\n"), /journey.shards: .*Three.* was selected but did not run/);
  const twice = messages(mergeProblems(reports, [...ran, result(ids[0])], all, 2));
  assert.match(twice.join("\n"), /journey.shards: .*One.* ran 2 times/);
  const failed = messages(mergeProblems(reports, [result(ids[0], "failed"), ...ran.slice(1)], all, 2));
  assert.match(failed.join("\n"), /journey.failed: .*One.* failed/);
});

test("ci.yml: the shard matrix and the merge job agree on JOURNEY_SHARDS", () => {
  const ci = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
  const count = [...ci.matchAll(/JOURNEY_SHARDS: (\d+)/g)].map((m) => Number(m[1]));
  assert.equal(count.length, 2, "the journey-shard and journeys jobs each set JOURNEY_SHARDS");
  assert.equal(count[0], count[1]);
  assert.equal(count[0], 6);
  const matrix = ci.match(/shard: \[([\d, ]+)\]/);
  assert.deepEqual(matrix?.[1].split(",").map((n) => Number(n.trim())), Array.from({ length: count[0] }, (_, i) => i + 1));
});
