// quick-check's mapping from changed paths to checks (fast-checks design 1, 2): the fail-safe paths and the scripts
// the checks use run the full suite, rules add up, a module's files run that module's checks, docs run only the
// text checks, the push's own refs decide what changed, and the real repo has no file or step the mapping misses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import {
  alwaysRun, changedPaths, checkEntries, checkOrder, checkScriptsIn, ciOnly, contextOf, describePlan, dumpJustfile,
  fallbacks, parsePushed, plan, prPlan, pushedPaths, rules, rustModuleSteps, rustModulesIn,
} from "./quick.ts";
import type { Context } from "./quick.ts";
import { workspacesOf } from "./rust.ts";
import { ignoredBySelection } from "../journeys/select.ts";
import { cleanGitEnv, makeTree, writeTree } from "../lib/fixture.ts";
import { repoRoot } from "../lib/repo.ts";

/** An order of `just check`, `test` expanded, without timing-check, to show that a step missing from it is left out. */
const order = [
  "fmt-check", "lint-check", "earful-test", "clerical-test", "herdr-voice-test", "script-test", "aws-lc-check",
  "script-type-check", "schema-check", "client-check", "compat-check", "protocol-needs-check", "cli-check",
  "lock-check", "spec-check", "adr-check", "docs-check", "module-check", "mod-protocol-check", "mod-check",
  "mod-call-check", "journey-check", "just-check", "deps-check", "vet-check", "secrets-check", "suppress-check",
  "actions-check", "release-features-check", "notices-check",
];
const rust = ["clerical", "earful"];
const ctx: Context = { order, rustModules: rust, checkScripts: new Set(["scripts/dev.ts", "scripts/journeys/select.ts"]) };
const steps = (paths: string[]) => {
  const p = plan(paths, ctx);
  assert.equal(p.full, null, `expected no full run for ${paths.join(", ")}, got: ${p.full}`);
  return p.steps.map((s) => s.step);
};
const text = alwaysRun.filter((s) => order.includes(s));
const full = (path: string) => plan([path], ctx).full;

test("docs, plans and records run only the text checks", () => {
  for (const path of ["README.md", "docs/adrs/0002-prefer-static-checks.md", "openspec/changes/x/tasks.md", "modules/earful/README.md", "modules/herdr-voice/README.md", "LICENSE", "modules/earful/CODEOWNERS"]) {
    assert.deepEqual(steps([path]), text, path);
  }
});

test("no changed file at all runs the full suite, never nothing", () => {
  assert.equal(plan([], ctx).full, "no changed file was found");
  assert.equal(prPlan([], ctx).full, "no changed file was found");
});

test("every fail-safe path runs the full suite", () => {
  for (const path of [
    "justfile", "modules/earful/justfile", "flake.nix", "flake.lock", "nix/shell.nix", "rust-toolchain.toml",
    ".cargo/config.toml", "scripts/check/docs.ts", "scripts/check/quick.ts", "scripts/lib/repo.ts",
    ".github/workflows/ci.yml", ".github/CODEOWNERS", "lefthook.yml", "scripts/hook-env", "modules/earful/Cargo.lock",
    "pnpm-lock.yaml", "package.json", "modules/earful/clients/ts/package.json", "deny.toml", ".gitleaks.toml",
  ]) {
    assert.equal(full(path), `${path} changed`, path);
  }
});

test("a path no rule names runs the full suite and says so", () => {
  assert.match(full("somewhere/new.txt") ?? "", /somewhere\/new\.txt changed, and no rule in scripts\/check\/quick\.ts names it/);
  assert.notEqual(plan(["README.md", "tools/x.sh"], ctx).full, null);
});

test("a script a check runs or imports runs the full suite; another script runs the script tests", () => {
  assert.equal(full("scripts/dev.ts"), "scripts/dev.ts changed, and a check runs or imports it");
  assert.equal(full("scripts/journeys/select.ts"), "scripts/journeys/select.ts changed, and a check runs or imports it");
  assert.deepEqual(steps(["scripts/ci-issue.ts"]).filter((s) => !text.includes(s)), ["script-test", "script-type-check"]);
});

test("a Rust file runs fmt, clippy and the tests of its module only, never journeys or model tests", () => {
  const s = steps(["modules/earful/crates/earful/src/session/mod.rs"]);
  assert.deepEqual(s.slice(0, 4), ["fmt-check earful", "lint-check earful", "earful-test", "aws-lc-check"]);
  for (const never of ["clerical-test", "herdr-voice-test", "script-test", "journey-check", "model-test", "fmt-check", "lint-check"]) {
    assert.ok(!s.includes(never), `${never} in ${s.join(", ")}`);
  }
  const c = steps(["modules/clerical/src/main.rs"]);
  assert.deepEqual(c.slice(0, 3), ["fmt-check clerical", "lint-check clerical", "clerical-test"]);
  assert.ok(!c.includes("aws-lc-check"));
});

test("two modules merge into one step per recipe, in the order of just check", () => {
  const s = steps(["modules/earful/crates/earful/src/lib.rs", "modules/clerical/src/main.rs"]);
  assert.deepEqual(s.slice(0, 4), ["fmt-check clerical earful", "lint-check clerical earful", "earful-test", "clerical-test"]);
  const positions = s.map((x) => order.indexOf(x.split(" ")[0]));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
});

test("rules add up: the protocol's manifest runs the protocol checks and the dependency checks", () => {
  const s = steps(["modules/earful/crates/earful-proto/Cargo.toml"]);
  for (const step of ["schema-check", "mod-protocol-check", "deps-check", "vet-check", "notices-check", "release-features-check", "aws-lc-check", "earful-test"]) {
    assert.ok(s.includes(step), `${step} missing from ${s.join(", ")}`);
  }
  assert.ok(steps(["modules/earful/schema/earful.openrpc.json"]).includes("schema-check"));
  assert.ok(steps(["modules/earful/supply-chain/audits.toml"]).includes("vet-check"));
  assert.ok(steps(["modules/earful/tests/models/PATHS"]).includes("actions-check"));
  assert.ok(steps(["modules/herdr-voice/CHANGELOG.md"]).includes("release-features-check"));
});

test("the mod runs its tests and herdr-app's checks, and none of the Rust ones", () => {
  const mod = steps(["modules/herdr-voice/mod/lib/earful.js"]);
  for (const s of ["herdr-voice-test", "mod-check", "mod-call-check", "mod-protocol-check"]) assert.ok(mod.includes(s), s);
  assert.ok(!mod.some((s) => s.startsWith("lint-check")));
});

test("a step not in just check is left out, and the plan names what asked for each step", () => {
  assert.ok(!steps(["README.md"]).includes("timing-check"));
  assert.ok(plan(["README.md"], { ...ctx, order: [...order, "timing-check"] }).steps.some((s) => s.step === "timing-check"));
  const p = plan(["modules/clerical/src/main.rs"], ctx);
  assert.match(describePlan(p, 1), /lint-check clerical \(modules\/clerical\/src\/main\.rs\)/);
  assert.match(describePlan(plan(["justfile"], ctx), 1), /the full just check runs \(justfile changed\)/);
});

test("pr-check: docs and records take the quick plan, any code the full suite", () => {
  const pr = (paths: string[]) => prPlan(paths, ctx);
  assert.equal(pr(["README.md", "openspec/changes/x/design.md"]).full, null);
  assert.deepEqual(pr(["modules/earful/supply-chain/audits.toml"]).steps.map((s) => s.step).filter((s) => !text.includes(s)), ["vet-check"]);
  assert.equal(pr(["README.md", "modules/clerical/src/main.rs"]).full, "modules/clerical/src/main.rs is code");
  assert.equal(pr(["scripts/ci-issue.ts"]).full, "scripts/ci-issue.ts is code");
  assert.equal(pr(["justfile"]).full, "justfile changed");
  // The journey selection runs a journey for these, so CI must run journey-check.
  assert.equal(pr(["modules/herdr-voice/docs/demo.gif"]).full, "modules/herdr-voice/docs/demo.gif is code");
  assert.equal(pr([".claude/settings.json"]).full, ".claude/settings.json is code");
});

test("pr-check agrees with the journey selection: every tracked file that takes the light path selects no journey", () => {
  const real = contextOf(repoRoot);
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8", env: cleanGitEnv() }).split("\0").filter(Boolean);
  const light = files.filter((f) => prPlan([f], real).full === null);
  assert.ok(light.includes("README.md"));
  assert.deepEqual(light.filter((f) => !ignoredBySelection(f)), []);
});

test("in this repo: every step of just check has a trigger, every trigger is a step, no tracked file is unknown", () => {
  const real = contextOf(repoRoot);
  const named = new Set([
    ...alwaysRun, ...[...rules, ...fallbacks].flatMap((r) => (typeof r.steps === "function" ? real.rustModules.flatMap((m) => (r.steps as (m: string) => string[])(m)) : r.steps)),
    ...real.rustModules.flatMap(rustModuleSteps),
  ].map((s) => s.split(" ")[0]));
  for (const recipe of named) assert.ok(real.order.includes(recipe), `${recipe} is not a step of just check`);
  for (const recipe of real.order) assert.ok(named.has(recipe) || ciOnly.has(recipe), `no rule runs ${recipe}; add one to scripts/check/quick.ts, or to ciOnly`);
  assert.ok(!real.order.includes("test"), "test is expanded into its parts");
  assert.deepEqual(rustModulesIn(repoRoot), rust);
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8", env: cleanGitEnv() }).split("\0").filter(Boolean);
  const unknown = files.filter((f) => /no rule/.test(plan([f], real).full ?? ""));
  assert.deepEqual(unknown, [], "add a rule (or a fail-safe glob) for these files in scripts/check/quick.ts");
});

test("in this repo: the scripts the checks run or import are found, and checkEntries names every script a check recipe runs", () => {
  const scripts = checkScriptsIn(repoRoot);
  for (const f of ["scripts/dev.ts", "scripts/advisory-watch.ts", "scripts/release.ts", "scripts/journeys/select.ts", "scripts/codeowners.ts", ...checkEntries]) {
    assert.ok(scripts.has(f), `${f} is not among the check scripts`);
  }
  assert.ok(![...scripts].some((f) => f.startsWith("scripts/check/") || f.startsWith("scripts/lib/") || f.endsWith(".test.ts")));
  const dump = dumpJustfile(repoRoot);
  for (const step of checkOrder(dump)) {
    const body = JSON.stringify(dump.recipes[step]?.body ?? []);
    for (const m of body.matchAll(/(?:\.\.\/)*\/?((?:[\w.-]+\/)*scripts\/[\w./-]+\.ts)/g)) {
      const mention = m[1];
      if (mention.startsWith("scripts/check/") || mention.startsWith("scripts/lib/")) continue;
      assert.ok(checkEntries.some((e) => e.endsWith(mention)), `${step} runs ${mention}; add it to checkEntries in scripts/check/quick.ts`);
    }
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: cleanGitEnv() });
}

/** A clone whose origin/main is the first commit, on branch `work` with one commit that changes docs/a.md. */
function pushRepo() {
  const origin = makeTree({ "README.md": "# Fixture\n", "docs/a.md": "a\n", "modules/m/x.js": "x\n" });
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "first");
  const root = makeTree({});
  git(root, "clone", "-q", `file://${origin}`, ".");
  const main = git(root, "rev-parse", "HEAD").trim();
  git(root, "checkout", "-q", "-b", "work");
  writeTree(root, { "docs/a.md": "a2\n" });
  git(root, "commit", "-q", "-am", "one");
  const one = git(root, "rev-parse", "HEAD").trim();
  writeTree(root, { "modules/m/x.js": "x2\n" });
  git(root, "commit", "-q", "-am", "two");
  const two = git(root, "rev-parse", "HEAD").trim();
  return { root, main, one, two };
}
const Z = "0".repeat(40);
const line = (localRef: string, localSha: string, remoteRef: string, remoteSha: string) => `${localRef} ${localSha} ${remoteRef} ${remoteSha}\n`;

test("pushed refs: a new branch is compared with its merge base with origin/main", () => {
  const { root, two } = pushRepo();
  const r = pushedPaths(root, parsePushed(line("refs/heads/work", two, "refs/heads/work", Z)));
  assert.deepEqual(r, { paths: ["docs/a.md", "modules/m/x.js"] });
});

test("pushed refs: an existing branch is checked whole against origin/main, so an earlier push is checked again, plus the working tree", () => {
  const { root, one, two } = pushRepo();
  writeTree(root, { "new.txt": "n\n" });
  const r = pushedPaths(root, parsePushed(line("refs/heads/work", two, "refs/heads/work", one)));
  assert.deepEqual(r, { paths: ["docs/a.md", "modules/m/x.js", "new.txt"] });
});

test("quick-check reads stdin only with --stdin, so a pipe that never closes cannot block it", async () => {
  // stdin stays open: were it read, the child would wait for it forever.
  const child = spawn("node", [join(import.meta.dirname, "quick.ts"), "--plan"], { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const status = await new Promise<number | null>((done) => child.on("close", done));
  child.stdin.destroy();
  assert.equal(status, 0);
  assert.match(out, /^quick-check: /);
});

test("pushed refs: a remote sha git does not have falls back to the merge base with origin/main", () => {
  const { root, two } = pushRepo();
  const r = pushedPaths(root, parsePushed(line("refs/heads/work", two, "refs/heads/work", "1".repeat(40))));
  assert.deepEqual(r, { paths: ["docs/a.md", "modules/m/x.js"] });
});

test("pushed refs: a push that is not HEAD, or a tag, runs the full suite; one that only deletes checks nothing", () => {
  const { root, one, two } = pushRepo();
  assert.match(JSON.stringify(pushedPaths(root, parsePushed(line("refs/heads/other", one, "refs/heads/other", Z)))), /is not HEAD/);
  assert.match(JSON.stringify(pushedPaths(root, parsePushed(line("refs/tags/v1", two, "refs/tags/v1", Z)))), /a tag is pushed/);
  assert.deepEqual(pushedPaths(root, parsePushed(line("(delete)", Z, "refs/heads/old", one))), { deletions: true });
  // A deletion beside a real push adds nothing to it.
  const mixed = pushedPaths(root, parsePushed(line("(delete)", Z, "refs/heads/old", one) + line("refs/heads/work", two, "refs/heads/work", one)));
  assert.deepEqual(mixed, { paths: ["docs/a.md", "modules/m/x.js"] });
});

test("pushed refs: a push whose branch is main itself changes nothing, which runs the full suite", () => {
  const { root, main } = pushRepo();
  git(root, "checkout", "-q", "main");
  const r = pushedPaths(root, parsePushed(line("refs/heads/main", main, "refs/heads/main", main)));
  assert.deepEqual(r, { paths: [] });
  assert.equal(plan((r as { paths: string[] }).paths, ctx).full, "no changed file was found");
});

test("without origin/main it cannot tell what changed, which runs the full suite", () => {
  const root = makeTree({ "README.md": "x\n" });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: cleanGitEnv() });
  const r = changedPaths(root);
  assert.ok("error" in r && /origin\/main/.test(r.error), JSON.stringify(r));
});

test("fmt-check and lint-check take module names, and refuse one that is not a Rust module", () => {
  assert.deepEqual(workspacesOf(repoRoot, []), ["modules/clerical/Cargo.toml", "modules/earful/Cargo.toml"]);
  assert.deepEqual(workspacesOf(repoRoot, ["earful"]), ["modules/earful/Cargo.toml"]);
  assert.throws(() => workspacesOf(repoRoot, ["herdr-voice"]), /herdr-voice is not a module with a Cargo\.toml/);
});
