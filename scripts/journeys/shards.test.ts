// Per-path shards (fast-checks design 7): paths of one journey run in different shards, each writing a blob report,
// and the merge replays them all through the journey reporter. These run a stand-in journey (fixtures/shards/, no
// sandbox) both ways and check that the merge is exactly as strict as one run: the same storyboard, the same
// shared-step failure, and a path run twice, a path that failed, a shard whose blob is missing and a merge where the
// reporter never ran all caught.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import { mergeBlobs, mergeProblems, runBlob, runPlaywright } from "./run.ts";
import type { JourneyPath } from "./run.ts";
import type { PathResult } from "./lib/plan.ts";

const config = join(repoRoot, "scripts/journeys/fixtures/shards/playwright.config.ts");
const canRun = existsSync(join(repoRoot, "node_modules/@playwright/test")) && spawnSync("sh", ["-c", "command -v magick"]).status === 0;
// In CI they never skip: a missing tool fails them there.
const skip = !canRun && !process.env.CI && "needs node_modules and ImageMagick (the dev shell)";
const path = (title: string): JourneyPath => ({ project: "fixture", file: "scripts/journeys/fixtures/shards/fixture.journey.ts", titles: ["Fixture: two paths", title], tags: [] });
const line = (title: string) => `[fixture] › fixture.journey.ts › Fixture: two paths › ${title}`;

/** A fresh dev folder; `run` gets its env. Storyboards and results go under it, as HERDR_VOICE_DEV_DIR says. */
function inDev<T>(f: (dev: string, env: Record<string, string>) => T): T {
  const dev = mkdtempSync("/tmp/hvt-shards-");
  try {
    return f(dev, { HERDR_VOICE_DEV_DIR: dev });
  } finally {
    rmSync(dev, { recursive: true, force: true });
  }
}

/** Runs `shards` (each a list of path titles) as blob shards, then merges them; returns what one run would show. */
interface Shard {
  titles: string[];
  env?: Record<string, string>;
  /** The shard's Playwright status, when not 0. */
  status?: number;
  /** The shard ran, but its blob never reached the merge. */
  lostBlob?: boolean;
}

function sharded(dev: string, env: Record<string, string>, shards: Shard[], mergeEnv: Record<string, string> = {}) {
  const blobs = join(dev, "blobs");
  mkdirSync(blobs, { recursive: true });
  shards.forEach((s, i) => {
    // Each shard has its own dev folder, as each CI job its own runner: the merge must not write where a shard did.
    const own = join(dev, `shard-${i + 1}`);
    const list = join(dev, `list-${i}.txt`);
    const blob = join(blobs, `shard-${i + 1}.zip`);
    writeFileSync(list, `${s.titles.map(line).join("\n")}\n`);
    const r = runBlob(config, list, blob, { ...env, HERDR_VOICE_DEV_DIR: own, ...s.env });
    if (s.status === undefined) assert.equal(r.status, 0, r.output);
    else assert.notEqual(r.status, 0);
    assert.equal(existsSync(join(own, "journeys/storyboards")), false, "a shard writes no storyboard");
    if (s.lostBlob) rmSync(blob);
  });
  const r = mergeBlobs(config, blobs, { ...env, ...mergeEnv });
  return { ...r, ...outputs(dev) };
}

function unsharded(dev: string, env: Record<string, string>) {
  const r = runPlaywright(config, [], env);
  return { ...r, ...outputs(dev) };
}

function outputs(dev: string) {
  const boards = join(dev, "journeys/storyboards/fixture");
  const results = join(dev, "journeys/results.json");
  return {
    boards: existsSync(boards) ? readdirSync(boards).sort() : [],
    html: existsSync(join(boards, "fixture.html")) ? readFileSync(join(boards, "fixture.html"), "utf8") : "",
    results: existsSync(results) ? (JSON.parse(readFileSync(results, "utf8")) as PathResult[]) : [],
  };
}

test("paths of one journey in two shards merge into the storyboard one run makes", { skip }, () => {
  const one = inDev((dev, env) => unsharded(dev, env));
  const two = inDev((dev, env) => sharded(dev, env, [{ titles: ["A"] }, { titles: ["B"] }]));
  assert.equal(one.status, 0, one.output);
  assert.equal(two.status, 0, two.output);
  assert.deepEqual(two.boards, one.boards);
  assert.ok(one.html.includes("Path A") && one.html.includes("Path B"));
  assert.equal(two.html, one.html);
  assert.deepEqual(two.results.map((r) => `${r.id} ${r.status}`).sort(), one.results.map((r) => `${r.id} ${r.status}`).sort());
});

test("a shared step that looks different across shards fails the merge as it fails one run", { skip }, () => {
  const differ = { SHARD_FIXTURE_SHARED_IN_B: "yellow" };
  const one = inDev((dev, env) => unsharded(dev, { ...env, ...differ }));
  const two = inDev((dev, env) => sharded(dev, env, [{ titles: ["A"] }, { titles: ["B"], env: differ }]));
  const message = /journey fixture: step "start" looks different in path "B" than in "A"/;
  assert.notEqual(one.status, 0);
  assert.match(one.output, message);
  assert.notEqual(two.status, 0);
  assert.match(two.output, message);
});

test("a path that two shards ran is caught", { skip }, () => {
  const two = inDev((dev, env) => sharded(dev, env, [{ titles: ["A"] }, { titles: ["A", "B"] }]));
  const problems = mergeProblems([{ shard: "1/2", status: 0 }, { shard: "2/2", status: 0 }], two.results, [path("A"), path("B")], 2);
  assert.deepEqual(problems.map((p) => p.message), ["fixture › scripts/journeys/fixtures/shards/fixture.journey.ts › Fixture: two paths › A ran 2 times"]);
});

test("a path that failed in a shard fails the merge, by the results, whatever the shard reported", { skip }, () => {
  const two = inDev((dev, env) => sharded(dev, env, [{ titles: ["A"] }, { titles: ["B"], env: { SHARD_FIXTURE_FAIL_B: "1" }, status: 1 }]));
  assert.ok(two.results.some((r) => r.id.endsWith("› B") && r.status !== "passed"), JSON.stringify(two.results));
  // Even with both shards reporting success, the merged results name the failed path.
  const problems = mergeProblems([{ shard: "1/2", status: 0 }, { shard: "2/2", status: 0 }], two.results, [path("A"), path("B")], 2);
  assert.deepEqual(problems.map((p) => p.message), ["fixture › scripts/journeys/fixtures/shards/fixture.journey.ts › Fixture: two paths › B failed"]);
});

test("a shard that reported but whose blob is missing leaves its paths not run", { skip }, () => {
  const two = inDev((dev, env) => sharded(dev, env, [{ titles: ["A"] }, { titles: ["B"], lostBlob: true }]));
  const problems = mergeProblems([{ shard: "1/2", status: 0 }, { shard: "2/2", status: 0 }], two.results, [path("A"), path("B")], 2);
  assert.deepEqual(problems.map((p) => p.message), ["fixture › scripts/journeys/fixtures/shards/fixture.journey.ts › Fixture: two paths › B was selected but did not run"]);
});

test("a merge where the journey reporter did not run fails, though merge-reports exits 0", { skip }, () => {
  const two = inDev((dev, env) => sharded(dev, env, [{ titles: ["A"] }, { titles: ["B"] }], { SHARD_FIXTURE_NO_REPORTER: "1" }));
  assert.equal(two.status, 1);
  assert.match(two.output, /the journey reporter did not run at the merge/);
});
