// quick-check's mapping from changed paths to checks (fast-checks design 1, 2): the fail-safe paths run every local
// check but never the journeys, a justfile change runs the checks of the recipes it changes, a script runs the checks
// that use it, rules add up, a module's files run that module's checks, docs run only the text checks, the push's own
// refs decide what changed, and the real repo has no file or step the mapping misses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  alwaysRun, changedPaths, checkOrder, ciOnly, contextOf, describePlan, dumpJustfile, fallbacks, justfileChangeSince,
  hookStep, justfileSteps, localSteps, parsePushed, plan, prPlan, pushedPaths, rules, rustModuleSteps, rustModulesIn,
} from "./quick.ts";
import type { Context } from "./quick.ts";
import { workspacesOf } from "./rust.ts";
import { ignoredBySelection } from "../journeys/select.ts";
import { cleanGitEnv, makeTree, writeTree } from "../lib/fixture.ts";
import { repoRoot } from "../lib/repo.ts";
import { get, parseYaml } from "../lib/yaml.ts";
import type { Node } from "../lib/yaml.ts";

/** An order of `just check`, `test` expanded, without timing-check, to show that a step missing from it is left out. */
const order = [
  "fmt-check", "lint-check", "earful-test", "clerical-test", "herdr-voice-test", "script-test", "aws-lc-check",
  "script-type-check", "schema-check", "client-check", "compat-check", "protocol-needs-check", "cli-check",
  "lock-check", "spec-check", "adr-check", "docs-check", "module-check", "mod-protocol-check", "mod-check",
  "mod-call-check", "journey-check", "just-check", "deps-check", "vet-check", "secrets-check", "suppress-check",
  "actions-check", "release-features-check", "notices-check",
];
const rust = ["clerical", "earful"];
const ctx: Context = {
  order,
  rustModules: rust,
  usedBy: new Map([
    ["scripts/dev.ts", ["cli-check", "mod-check"]],
    ["scripts/check/docs.ts", ["docs-check"]],
    ["scripts/check/rust.ts", ["fmt-check", "lint-check"]],
    ["scripts/check/timing-allow.json", ["deps-check"]],
  ]),
  selfScripts: new Set(["scripts/check/quick.ts", "scripts/journeys/select.ts", "scripts/lib/repo.ts"]),
  justfileReaders: ["adr-check", "module-check", "just-check", "actions-check"],
  githubReaders: ["docs-check", "vet-check", "actions-check"],
};
const steps = (paths: string[]) => {
  const p = plan(paths, ctx);
  assert.equal(p.full, null, `expected no full run for ${paths.join(", ")}, got: ${p.full}`);
  return p.steps.map((s) => s.step);
};
const text = alwaysRun.filter((s) => order.includes(s.split(" ")[0]));
const full = (path: string) => plan([path], ctx).full;

test("docs, plans and records run only the text checks", () => {
  for (const path of ["README.md", "docs/adrs/0002-prefer-static-checks.md", "openspec/changes/x/tasks.md", "modules/earful/README.md", "modules/herdr-voice/README.md", "LICENSE", "modules/earful/CODEOWNERS"]) {
    assert.deepEqual(steps([path]), text, path);
  }
});

test("the text checks leave clippy out of suppress-check: lint-check runs the same lints for each changed Rust module", () => {
  assert.ok(steps(["README.md"]).includes("suppress-check --markers-only"));
  assert.ok(rustModuleSteps("clerical").includes("lint-check clerical"));
  assert.ok(steps(["modules/clerical/src/main.rs"]).includes("suppress-check --markers-only"));
});

test("no changed file at all runs every check, never nothing", () => {
  assert.equal(plan([], ctx).full, "no changed file was found");
  assert.equal(prPlan([], ctx).full, "no changed file was found");
});

test("every fail-safe path runs every check", () => {
  for (const path of [
    "flake.nix", "flake.lock", "nix/shell.nix", "rust-toolchain.toml", ".cargo/config.toml", "lefthook.yml",
    "scripts/hook-env", "modules/earful/Cargo.lock", "pnpm-lock.yaml", "package.json",
    "modules/earful/clients/ts/package.json", "deny.toml", ".gitleaks.toml",
  ]) {
    assert.equal(full(path), `${path} changed`, path);
  }
});

test("the local fallback is every step of just check but the journeys, and says CI runs them", () => {
  const all = localSteps(order).map((s) => s.step);
  assert.deepEqual(all, order.filter((s) => s !== "journey-check"));
  assert.match(describePlan(plan(["flake.nix"], ctx), 1), /every check but the journeys runs \(flake\.nix changed\); CI runs the journeys/);
  assert.match(describePlan(prPlan(["flake.nix"], ctx), 1, true), /pr-check: every check but the journeys runs \(flake\.nix changed\); the journey jobs run those/);
});

test("a script quick-check itself runs on runs every check", () => {
  for (const path of ["scripts/check/quick.ts", "scripts/journeys/select.ts", "scripts/lib/repo.ts"]) {
    assert.equal(full(path), `${path} changed, and quick-check itself runs on it`);
  }
});

test("a justfile change runs just-check, the checks that read the justfile, and those of the recipes it changes", () => {
  const withJust = { ...ctx, justfile: { steps: ["earful-test"] } };
  const s = plan(["justfile", "modules/earful/justfile"], withJust).steps.map((x) => x.step);
  for (const step of ["just-check", "adr-check", "module-check", "actions-check", "earful-test"]) assert.ok(s.includes(step), `${step} missing from ${s.join(", ")}`);
  for (const never of ["clerical-test", "fmt-check", "journey-check"]) assert.ok(!s.some((x) => x.startsWith(never)), never);
  assert.equal(plan(["justfile"], { ...ctx, justfile: { full: "the check recipe changed" } }).full, "justfile changed, and the check recipe changed");
  // Nobody read the justfile's change: every check.
  assert.equal(full("justfile"), "justfile changed");
});

test("a workflow change runs actions-check and the checks that read .github, not the full suite", () => {
  const s = steps([".github/workflows/ci.yml"]);
  for (const step of ["actions-check", "docs-check", "vet-check"]) assert.ok(s.includes(step), step);
  assert.ok(!s.some((x) => /test|lint|journey/.test(x)), s.join(", "));
});

test("a script runs the checks that run or import it, and the script tests", () => {
  const extra = (path: string) => steps([path]).filter((s) => !text.includes(s));
  assert.deepEqual(extra("scripts/check/docs.ts"), ["script-test", "script-type-check"]);
  assert.ok(steps(["scripts/check/docs.ts"]).includes("docs-check"));
  assert.deepEqual(extra("scripts/dev.ts"), ["script-test", "script-type-check", "cli-check", "mod-check"]);
  // A step asked for without module arguments runs for every module.
  assert.deepEqual(steps(["scripts/check/rust.ts", "modules/earful/src/lib.rs"]).slice(0, 2), ["fmt-check", "lint-check"]);
  assert.ok(steps(["scripts/check/timing-allow.json"]).includes("deps-check"), "a file a check reads");
});

test("a path no rule names runs the full suite and says so", () => {
  assert.match(full("somewhere/new.txt") ?? "", /somewhere\/new\.txt changed, and no rule in scripts\/check\/quick\.ts names it/);
  assert.notEqual(plan(["README.md", "tools/x.sh"], ctx).full, null);
});

test("a script no check uses runs only the script tests", () => {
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
  assert.match(describePlan(plan(["justfile"], ctx), 1), /every check but the journeys runs \(justfile changed\)/);
});

test("pr-check: docs and records take the quick plan, any code the full suite", () => {
  const pr = (paths: string[]) => prPlan(paths, ctx);
  assert.equal(pr(["README.md", "openspec/changes/x/design.md"]).full, null);
  // The gallery folder is a published release, which CI's gallery job checks.
  assert.equal(pr(["gallery/herdr-voice/mods/herdr-voice/main.js", "gallery/herdr-voice/preview.png"]).full, null);
  assert.deepEqual(pr(["modules/earful/supply-chain/audits.toml"]).steps.map((s) => s.step).filter((s) => !text.includes(s)), ["vet-check"]);
  assert.equal(pr(["README.md", "modules/clerical/src/main.rs"]).full, "modules/clerical/src/main.rs is code");
  assert.equal(pr(["scripts/ci-issue.ts"]).full, "scripts/ci-issue.ts is code");
  assert.equal(pr(["justfile"]).full, "justfile changed");
  // The checks themselves: quick-check maps them, but CI runs everything for them.
  for (const path of ["scripts/check/docs.ts", ".github/workflows/ci.yml", "modules/earful/justfile"]) {
    assert.equal(prPlan([path], { ...ctx, justfile: { steps: [] } }).full, `${path} changed`, path);
  }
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

test("in this repo: the scripts each check uses are found, and quick-check's own run every check", () => {
  const real = contextOf(repoRoot);
  const uses = (file: string) => real.usedBy.get(file) ?? [];
  for (const [file, step] of [
    ["scripts/check/docs.ts", "docs-check"], ["scripts/check/rust.ts", "lint-check"], ["scripts/adr.ts", "adr-check"],
    ["scripts/notices.ts", "notices-check"], ["scripts/dev.ts", "mod-check"], ["scripts/protocol-needs.ts", "protocol-needs-check"],
    ["scripts/release.ts", "release-features-check"], ["scripts/check/timing-allow.json", "timing-check"],
    ["modules/earful/clients/ts/scripts/generate.ts", "client-check"], ["scripts/lib/repo.ts", "docs-check"], ["scripts/lib/tools.ts", "lint-check"],
  ]) {
    assert.ok(uses(file).includes(step), `${file} is not used by ${step}: ${uses(file).join(", ")}`);
  }
  assert.ok(![...real.usedBy.values()].flat().includes("journey-check"), "journeys never run locally");
  for (const f of ["scripts/check/quick.ts", "scripts/lib/repo.ts", "scripts/journeys/select.ts"]) assert.ok(real.selfScripts.has(f), f);
  for (const step of ["just-check", "module-check", "adr-check"]) assert.ok(real.justfileReaders.includes(step), step);
  for (const step of ["actions-check", "docs-check"]) assert.ok(real.githubReaders.includes(step), step);
  // Every .ts file a check recipe names, from the root or from its module's folder, is a file that check uses.
  for (const step of real.order.filter((s) => !ciOnly.has(s))) {
    const body = JSON.stringify(real.dump.recipes[step]?.body ?? []);
    // A name after `*` or `.` is part of a glob, such as the tests a test recipe runs.
    for (const [name] of body.matchAll(/(?<![\w.*-])[\w-]+\.ts\b/g)) {
      assert.ok([...real.usedBy].some(([f, s]) => f.endsWith(`/${name}`) && s.includes(step)), `${step} names ${name}, but quick-check does not map it`);
    }
  }
  assert.ok(uses("modules/herdr-voice/scripts/protocol.ts").includes("mod-protocol-check"));
});

/** A justfile with a check, its steps and the recipes around them, for `justfileSteps`. */
const justfile = (over: Record<string, string> = {}) => {
  const recipes: Record<string, string> = {
    vars: 'check_steps := "lint test docs-check journey-check"\n',
    check: "check:\n    echo check\n",
    test: "test: unit-test other-test\n",
    "unit-test": "unit-test: build\n    echo unit\n",
    "other-test": "other-test:\n    echo other\n",
    build: "build:\n    echo build\n",
    lint: "lint:\n    echo lint\n",
    "docs-check": "docs-check:\n    echo docs\n",
    "journey-check": "journey-check: build\n    echo journeys\n",
    "release-dry-run": "release-dry-run: docs-check\n    echo dry\n",
    dev: "dev:\n    echo dev\n",
    ...over,
  };
  return dumpJustfile(makeTree({ justfile: Object.values(recipes).join("\n") }));
};

test("justfileSteps: a changed recipe runs the checks that are it, depend on it or that it depends on", () => {
  const before = justfile();
  const order = checkOrder(before);
  const after = (over: Record<string, string>) => justfileSteps([before], justfile(over), order);
  assert.deepEqual(after({ dev: "dev:\n    echo dev2\n" }), { steps: [] });
  assert.deepEqual(after({ build: "build:\n    echo build2\n" }), { steps: ["unit-test"] }, "journey-check depends on build too, but only CI runs it");
  assert.deepEqual(after({ "unit-test": "unit-test: build\n    echo unit2\n" }), { steps: ["unit-test"] });
  assert.deepEqual(after({ test: "test: unit-test\n" }), { steps: ["unit-test", "other-test"] }, "other-test left test");
  assert.deepEqual(after({ "release-dry-run": "release-dry-run: docs-check\n    echo dry2\n" }), { steps: ["docs-check"] });
  assert.deepEqual(after({ added: "added: lint\n    echo new\n" }), { steps: ["lint"] });
  assert.deepEqual(after({ dev: "" }), { steps: [] }, "a removed recipe that no check uses");
});

test("justfileSteps: a change to check, quick-check, a variable or a setting needs every check", () => {
  const before = justfile({ "quick-check": "quick-check:\n    echo quick\n" });
  const order = checkOrder(before);
  const after = (over: Record<string, string>) => justfileSteps([before], justfile({ "quick-check": "quick-check:\n    echo quick\n", ...over }), order);
  assert.deepEqual(after({ check: "check:\n    echo check2\n" }), { full: "the check recipe changed" });
  assert.deepEqual(after({ "quick-check": "quick-check:\n    echo quick2\n" }), { full: "the quick-check recipe changed" });
  assert.deepEqual(after({ vars: 'check_steps := "lint test"\n' }), { full: "the justfile's variables changed" });
  assert.deepEqual(after({ vars: 'set positional-arguments\ncheck_steps := "lint test docs-check journey-check"\n' }), { full: "the justfile's settings changed" });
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
  const { root, main, two } = pushRepo();
  const r = pushedPaths(root, parsePushed(line("refs/heads/work", two, "refs/heads/work", Z)));
  assert.deepEqual(r, { paths: ["docs/a.md", "modules/m/x.js"], bases: [main] });
});

test("pushed refs: an existing branch is checked whole against origin/main, so an earlier push is checked again, plus the working tree", () => {
  const { root, main, one, two } = pushRepo();
  writeTree(root, { "new.txt": "n\n" });
  const r = pushedPaths(root, parsePushed(line("refs/heads/work", two, "refs/heads/work", one)));
  assert.deepEqual(r, { paths: ["docs/a.md", "modules/m/x.js", "new.txt"], bases: [main, one] });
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

test("pushed refs: a force push after a rebase is compared with the new merge base only, after fetching a stale origin/main", () => {
  const { root, main, two } = pushRepo();
  const origin = git(root, "remote", "get-url", "origin").trim().replace("file://", "");
  // main moves on with a justfile change; the branch, already pushed as `two`, is rebased onto it.
  git(origin, "checkout", "-q", "main");
  writeTree(origin, { justfile: "x:\n    true\n" });
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "main moves");
  const moved = git(origin, "rev-parse", "HEAD").trim();
  git(root, "fetch", "-q", "origin");
  git(root, "rebase", "-q", "origin/main");
  const rebased = git(root, "rev-parse", "HEAD").trim();
  // origin/main is stale again, as in a clone that fetched main elsewhere.
  git(root, "update-ref", "refs/remotes/origin/main", main);
  const r = pushedPaths(root, parsePushed(line("refs/heads/work", rebased, "refs/heads/work", two)));
  assert.deepEqual(r, { paths: ["docs/a.md", "modules/m/x.js"], bases: [moved] }, "not justfile: main brought it");
});

test("pushed refs: a fetch of origin/main that hangs is cut off, and every check runs", () => {
  const { root, two } = pushRepo();
  // An origin whose transport never answers within the ceiling: the fake's 20 s sleep is far past 0.2 s.
  // timing: the fake transport that hangs, the state this test needs
  git(root, "config", "core.sshCommand", "sleep 20; :");
  git(root, "remote", "set-url", "origin", "ssh://hang.invalid/repo");
  // timing: the hook's fetch ceiling, the code under test, set low so the hang shows
  const r = pushedPaths(root, parsePushed(line("refs/heads/work", two, "refs/heads/work", Z)), 200);
  assert.deepEqual(r, { error: "git fetch origin main did not finish in 0.2 s" });
});

test("pushed refs: a remote sha git does not have falls back to the merge base with origin/main", () => {
  const { root, main, two } = pushRepo();
  const r = pushedPaths(root, parsePushed(line("refs/heads/work", two, "refs/heads/work", "1".repeat(40))));
  assert.deepEqual(r, { paths: ["docs/a.md", "modules/m/x.js"], bases: [main] });
});

test("pushed refs: a push that is not HEAD, or a tag, runs every check; one that only deletes checks nothing", () => {
  const { root, one, two } = pushRepo();
  assert.match(JSON.stringify(pushedPaths(root, parsePushed(line("refs/heads/other", one, "refs/heads/other", Z)))), /is not HEAD/);
  assert.match(JSON.stringify(pushedPaths(root, parsePushed(line("refs/tags/v1", two, "refs/tags/v1", Z)))), /a tag is pushed/);
  assert.deepEqual(pushedPaths(root, parsePushed(line("(delete)", Z, "refs/heads/old", one))), { deletions: true });
  // A deletion beside a real push adds nothing to it.
  const mixed = pushedPaths(root, parsePushed(line("(delete)", Z, "refs/heads/old", one) + line("refs/heads/work", two, "refs/heads/work", one)));
  assert.deepEqual((mixed as { paths: string[] }).paths, ["docs/a.md", "modules/m/x.js"]);
});

test("pushed refs: a push whose branch is main itself changes nothing, which runs every check", () => {
  const { root, main } = pushRepo();
  git(root, "checkout", "-q", "main");
  const r = pushedPaths(root, parsePushed(line("refs/heads/main", main, "refs/heads/main", main)));
  assert.deepEqual(r, { paths: [], bases: [main] });
  assert.equal(plan((r as { paths: string[] }).paths, ctx).full, "no changed file was found");
});

test("without origin/main it cannot tell what changed, which runs every check", () => {
  const root = makeTree({ "README.md": "x\n" });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: cleanGitEnv() });
  const r = changedPaths(root);
  assert.ok("error" in r && /origin\/main/.test(r.error), JSON.stringify(r));
});

test("fmt-check and lint-check take module names, and refuse one that is not a Rust module", () => {
  assert.deepEqual(workspacesOf(repoRoot, []), ["modules/clerical/Cargo.toml", "modules/earful/Cargo.toml", "modules/earful/fuzz/Cargo.toml"]);
  // A module's nested workspaces (its fuzz crate) are checked with it.
  assert.deepEqual(workspacesOf(repoRoot, ["earful"]), ["modules/earful/Cargo.toml", "modules/earful/fuzz/Cargo.toml"]);
  assert.deepEqual(workspacesOf(repoRoot, ["clerical"]), ["modules/clerical/Cargo.toml"]);
  assert.throws(() => workspacesOf(repoRoot, ["herdr-voice"]), /herdr-voice is not a module with a Cargo\.toml/);
});

test("justfileChangeSince reads the justfile at each base from git, and its imports", () => {
  const { root, main } = pushRepo();
  writeTree(root, { justfile: "import 'modules/m/justfile'\ncheck_steps := \"lint\"\nlint:\n    echo lint\n", "modules/m/justfile": "dev:\n    echo dev\n" });
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "justfile");
  const base = git(root, "rev-parse", "HEAD").trim();
  writeTree(root, { "modules/m/justfile": "dev: lint\n    echo dev\n" });
  const after = dumpJustfile(root);
  assert.deepEqual(justfileChangeSince(root, [base], after, ["lint"]), { steps: ["lint"] });
  assert.match(JSON.stringify(justfileChangeSince(root, [main], after, ["lint"])), /just cannot read the justfile at/, "main has no justfile");
  assert.deepEqual(justfileChangeSince(root, [], after, ["lint"]), { full: "git cannot say what the justfile was" });
});

test("in this repo: a change to a pnpm lock or manifest always runs a step that enforces pnpm's supply-chain policy online", () => {
  // lock-check checks pnpm-lock.yaml offline with --trust-lockfile (#101), so the policy rests on these steps.
  const real = contextOf(repoRoot);
  const lines = (recipe: string) => JSON.stringify(real.dump.recipes[recipe]?.body ?? []);
  // `--no-trust-lockfile` keeps the policy on whatever an environment variable (pnpm_config_trust_lockfile), a
  // nested .npmrc or a global config says.
  const installs = (recipe: string) => [...lines(recipe).matchAll(/pnpm install[^"]*/g)].map((m) => m[0]);
  const enforcing = (cmd: string) => /--frozen-lockfile\b/.test(cmd) && /--no-trust-lockfile\b/.test(cmd) && !/--(offline|lockfile-only|trust-lockfile)\b/.test(cmd);
  const policySteps = real.order.filter((r) => installs(r).some(enforcing));
  assert.ok(policySteps.includes("script-type-check"), `no check installs online with --no-trust-lockfile: ${policySteps.join(", ")}`);
  // Every install a recipe runs, in any justfile, keeps the policy on.
  const justfiles = ["justfile", ...readdirSync(join(repoRoot, "modules")).map((m) => `modules/${m}/justfile`)].filter((f) => existsSync(join(repoRoot, f)));
  const loose = justfiles.flatMap((f) =>
    readFileSync(join(repoRoot, f), "utf8").split("\n").flatMap((l, i) => (/^\s+pnpm install\b/.test(l) && !enforcing(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])),
  );
  assert.deepEqual(loose, [], "add --frozen-lockfile --no-trust-lockfile to these installs");
  // No setting may trust the lock file, which would skip the policy for every install.
  for (const f of ["pnpm-workspace.yaml", ".npmrc", "package.json"]) {
    if (existsSync(join(repoRoot, f))) assert.doesNotMatch(readFileSync(join(repoRoot, f), "utf8"), /trust-?lockfile/i, f);
  }
  const ran = (p: { full: string | null; steps: { step: string }[] }) =>
    p.full ? localSteps(real.order).map((s) => s.step) : p.steps.map((s) => s.step.split(" ")[0]);
  for (const path of ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", "modules/earful/clients/ts/package.json", "modules/new/package.json"]) {
    for (const [name, p] of [["quick-check", plan([path], real)], ["pr-check", prPlan([path], real)]] as const) {
      assert.ok(ran(p).some((s) => policySteps.includes(s)), `${name} on ${path} runs no step that enforces the policy`);
    }
  }
  // CI: the check job runs on every pull request and push, whatever paths changed, and runs pr-check or a full check.
  const job = get(get(parseYaml(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8")), "jobs"), "check");
  assert.ok(job, "ci.yml has no check job");
  assert.equal(get(job, "if"), undefined, "the check job must not depend on the changed paths");
  const needs = get(job, "needs");
  assert.ok(!needs || !JSON.stringify(needs).includes("changes"), "the check job must not wait on the path filters");
  const steps = (get(job, "steps") as Extract<Node, { kind: "seq" }>).items;
  const checks = steps.flatMap((st) => {
    const run = get(st, "run");
    const m = run?.kind === "scalar" ? /^nix develop -c just (check|ci-check|pr-check)$/.exec(run.value) : null;
    const when = get(st, "if");
    return m ? [{ recipe: m[1], when: when?.kind === "scalar" ? when.value : "" }] : [];
  });
  const on = (event: "push" | "pull_request") =>
    checks.filter(({ when }) => when === "" || when === `github.event_name ${event === "push" ? "==" : "!="} 'push'`).map((c) => c.recipe);
  assert.ok(on("pull_request").includes("pr-check"), `a pull request runs no pr-check: ${JSON.stringify(checks)}`);
  assert.ok(on("push").some((r) => r !== "pr-check"), `a push to main runs no full check: ${JSON.stringify(checks)}`);
});

test("the pre-push hook runs adr-check for review, so a Proposed record can be pushed; pr-check and ci-check refuse it", () => {
  assert.equal(hookStep("adr-check", false), "adr-check --allow-proposed");
  assert.equal(hookStep("adr-check", true), "adr-check");
  assert.equal(hookStep("spec-check", false), "spec-check");
  assert.equal(hookStep("lint-check earful", false), "lint-check earful");
});
