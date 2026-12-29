// rebase-verify (fast-checks design 6): a rebase only when main changed a file the pull request changes, or a path
// every check depends on, since CI ran; and the git and gh wrapper around that decision.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { calledWorkflows, changedSince, decide, moduleRefs, recipeInputs, recordBase, testedBase, workflowsAt, workflowSteps } from "./rebase.ts";
import { contextOf } from "./check/quick.ts";
import { repoRoot } from "./lib/repo.ts";
import type { Context } from "./check/quick.ts";
import { cleanGitEnv, makeTree, writeTree } from "./lib/fixture.ts";

/** quick-check's context, as for this repo but small: the steps each path runs come from its real rules. */
const ctx: Context = {
  order: [
    "fmt-check", "lint-check", "earful-test", "clerical-test", "herdr-voice-test", "script-test", "aws-lc-check",
    "script-type-check", "schema-check", "client-check", "compat-check", "protocol-needs-check", "cli-check",
    "lock-check", "spec-check", "adr-check", "docs-check", "module-check", "mod-protocol-check", "mod-check",
    "mod-call-check", "just-check", "deps-check", "vet-check", "secrets-check", "suppress-check", "timing-check",
    "actions-check", "release-features-check", "notices-check",
  ],
  rustModules: ["clerical", "earful"],
  usedBy: new Map([["scripts/dev.ts", ["mod-check"]]]),
  selfScripts: new Set(["scripts/check/quick.ts"]),
  justfileReaders: ["just-check"],
  githubReaders: ["actions-check"],
};

test("no rebase when main has not moved, or its changes and the pull request's share no check but the text ones", () => {
  assert.equal(decide(["README.md"], [], ctx).needed, false);
  const v = decide(["docs/a.md"], ["modules/earful/crates/earful/src/lib.rs", "modules/clerical/src/main.rs"], ctx);
  assert.equal(v.needed, false);
  assert.match(v.why, /2 files since CI ran, none that/);
  assert.equal(decide(["modules/earful/supply-chain/audits.toml"], ["modules/herdr-voice/mod/lib/x.js"], ctx).needed, false);
});

test("a rebase when main changed a file the pull request changes too", () => {
  const v = decide(["CONTRIBUTING.md", "docs/a.md"], ["CONTRIBUTING.md", "README.md"], ctx);
  assert.deepEqual(v, { needed: true, why: "main changed CONTRIBUTING.md since CI ran, and so does the pull request" });
});

test("a rebase when both sides run the same check: two edits in one crate, the mod against the protocol", () => {
  const crate = decide(["modules/earful/crates/earful/src/a.rs"], ["modules/earful/crates/earful/src/b.rs"], ctx);
  assert.equal(crate.needed, true);
  assert.match(crate.why, /: both run fmt-check$/);
  const protocol = decide(["modules/herdr-voice/mod/lib/rpc.js"], ["modules/earful/crates/earful-proto/src/lib.rs"], ctx);
  assert.equal(protocol.needed, true);
  assert.match(protocol.why, /: both run protocol-needs-check$/);
});

test("a rebase when both sides take a name that must be unique: an ADR number, a change, a spec", () => {
  const adr = decide(["docs/adrs/0024-a.md"], ["docs/adrs/0024-b.md"], ctx);
  assert.deepEqual(adr, { needed: true, why: "main and the pull request both add ADR 0024" });
  assert.match(decide(["openspec/changes/x/proposal.md"], ["openspec/changes/x/tasks.md"], ctx).why, /both change the OpenSpec change x/);
  assert.match(decide(["openspec/changes/a/specs/repo/y/spec.md"], ["openspec/changes/b/specs/repo/y/spec.md"], ctx).why, /both change the spec repo\/y/);
  assert.equal(decide(["docs/adrs/0024-a.md"], ["docs/adrs/0025-b.md"], ctx).needed, false);
});

test("a rebase for any change on main when the pull request changes what the checks are", () => {
  for (const path of ["scripts/check/docs.ts", "justfile", "scripts/lib/repo.ts", ".github/workflows/ci.yml", "scripts/dev.ts"]) {
    const v = decide([path], ["README.md"], ctx);
    assert.equal(v.needed, true, path);
    assert.match(v.why, new RegExp(`the pull request changes ${path.replace(/[./]/g, "\\$&")}, which every check depends on`));
  }
});

test("a workflow `required` does not depend on counts only for the checks it runs and actions-check (#78's fuzz.yml)", () => {
  const fuzz = ".github/workflows/fuzz.yml";
  const workflows = new Map([[fuzz, ["earful-fuzz-run"]], [".github/workflows/journeys.yml", ["journey-check"]]]);
  const inputs = (recipe: string) => (recipe === "earful-fuzz-run" ? ["modules/earful/**"] : []);
  // Main moved on in code fuzz.yml does not run: CI's result holds.
  const code = decide([fuzz], ["modules/herdr-voice/mod/lib/x.js", "modules/clerical/src/main.rs"], ctx, [], workflows, inputs);
  assert.equal(code.needed, false, code.why);
  // Main changed what `required` runs, or another workflow (both run actions-check): rebase.
  assert.match(decide([fuzz], [".github/workflows/ci.yml"], ctx, [], workflows, inputs).why, /main changed \.github\/workflows\/ci\.yml since CI ran, which every check depends on/);
  assert.match(decide([fuzz], [".github/workflows/journeys.yml"], ctx, [], workflows, inputs).why, /: both run actions-check$/);
  // Main changed what fuzz.yml's recipe reads, or the pull request changed it under a fuzz.yml main changed: rebase.
  const target = decide([fuzz], ["modules/earful/fuzz/fuzz_targets/rpc.rs"], ctx, [], workflows, inputs);
  assert.equal(target.needed, true);
  assert.match(target.why, /main changed modules\/earful\/fuzz\/fuzz_targets\/rpc\.rs since CI ran, which earful-fuzz-run of \.github\/workflows\/fuzz\.yml reads/);
  assert.match(decide(["modules/earful/fuzz/fuzz_targets/rpc.rs"], [fuzz], ctx, [], workflows, inputs).why, /the pull request changes modules\/earful\/fuzz\/fuzz_targets\/rpc\.rs, which earful-fuzz-run of \.github\/workflows\/fuzz\.yml on main reads/);
  // Fail-safe: a recipe whose inputs are unknown makes its workflow count as everything.
  assert.match(decide([fuzz], ["modules/clerical/src/main.rs"], ctx, [], workflows).why, /cannot tell what it reads \(earful-fuzz-run of \.github\/workflows\/fuzz\.yml\)/);
  // Fail-safe: a workflow whose checks are unknown (not read), a shared action, and any other .github file still
  // count as everything.
  for (const unknown of [".github/workflows/other.yml", ".github/actions/setup/action.yml", ".github/dependabot.yml"]) {
    const v = decide([unknown], ["modules/clerical/src/main.rs"], ctx, [], workflows);
    assert.match(v.why, /which every check depends on/, unknown);
  }
  // A workflow ci.yml calls is part of `required`: everything, whatever it runs.
  assert.equal(decide([".github/workflows/reused.yml"], ["README.md"], ctx, [], new Map([[".github/workflows/reused.yml", null]])).needed, true);
});

test("in this repo: fuzz.yml needs a rebase when main changed a fuzz target, the fuzz workspace or the protocol crate (#105 review)", () => {
  const real = contextOf(repoRoot);
  const inputs = recipeInputs(repoRoot, real.dump, real.order);
  const fuzz = ".github/workflows/fuzz.yml";
  const workflows = new Map([[fuzz, workflowSteps(readFileSync(join(repoRoot, fuzz), "utf8"))]]);
  for (const main of ["modules/earful/fuzz/fuzz_targets/rpc.rs", "modules/earful/fuzz/Cargo.toml", "modules/earful/crates/earful-proto/src/lib.rs"]) {
    const v = decide([fuzz], [main], real, [], workflows, inputs);
    assert.equal(v.needed, true, `${main}: ${v.why}`);
  }
  // Code fuzz never builds still leaves CI's result standing.
  const other = decide([fuzz], ["modules/clerical/src/main.rs"], real, [], workflows, inputs);
  assert.equal(other.needed, false, other.why);
  // Every recipe a workflow outside `required` runs has inputs rebase-verify can tell, or counts as everything.
  for (const recipe of ["earful-fuzz-run", "earful-release-build", "herdr-voice-release-pack", "release-publish", "journey-nightly-run"]) {
    assert.ok(real.dump.recipes[recipe], `${recipe} is not a recipe`);
    assert.notEqual(inputs(recipe), undefined, recipe);
  }
  assert.equal(inputs("no-such-recipe"), null);
  // A folder a script names stands for its files; a script that names modules/ by a variable reads every module.
  assert.ok(inputs("earful-release-build")!.includes("modules/**"));
  assert.ok(inputs("earful-release-build")!.includes("scripts/lib/**"));
});

test("the modules a text names: by path or by path parts; any other mention of modules/ means every module", () => {
  assert.deepEqual(moduleRefs("cd modules/earful/fuzz"), new Set(["earful"]));
  assert.deepEqual(moduleRefs('join(root, "modules", "earful", "Cargo.lock"); "modules/herdr-voice/mod"'), new Set(["earful", "herdr-voice"]));
  assert.equal(moduleRefs("for (const m of listModules(root)) join(root, `modules/${m}`)"), "all");
  assert.deepEqual(moduleRefs("node scripts/release.ts publish"), new Set());
});

test("what a workflow runs, and which workflows ci.yml calls", () => {
  const text = "jobs:\n  a:\n    steps:\n      - run: nix develop -c just earful-fuzz-run\n      - run: nix develop -c just journey-check all\n";
  assert.deepEqual(workflowSteps(text), ["earful-fuzz-run", "journey-check"]);
  const ci = "jobs:\n  r:\n    uses: ./.github/workflows/reused.yml\n  s:\n    steps:\n      - uses: actions/checkout@abc # v1\n";
  assert.deepEqual(calledWorkflows(ci), [".github/workflows/reused.yml"]);
});

test("a rebase when main deleted or renamed a file: the docs and link checks may now fail on the pull request", () => {
  const v = decide(["docs/a.md"], ["docs/old.md", "docs/new.md"], ctx, ["docs/old.md"]);
  assert.deepEqual(v, { needed: true, why: "main deleted or renamed docs/old.md since CI ran, which the docs and link checks read" });
});

test("a rebase when main changed something every check depends on, or a path the mapping does not know", () => {
  assert.match(decide(["README.md"], ["justfile"], ctx).why, /main changed justfile since CI ran, which every check depends on/);
  assert.equal(decide(["README.md"], ["modules/earful/Cargo.lock"], ctx).needed, true);
  assert.equal(decide(["README.md"], [".github/workflows/ci.yml"], ctx).needed, true);
  assert.equal(decide(["README.md"], ["somewhere/new.txt"], ctx).needed, true);
  assert.equal(decide(["README.md"], ["scripts/dev.ts"], ctx).needed, true);
  // The pull request's own unmappable path against main's code.
  assert.equal(decide(["somewhere/new.txt"], ["modules/clerical/src/main.rs"], ctx).needed, true);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: cleanGitEnv() });
}

/** An origin whose main moved twice after the pull request branched: once before CI ran (`tested`), once after. */
function fixture() {
  const origin = makeTree({ "README.md": "a\n", "docs/x.md": "x\n", "justfile": "j\n" });
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "first", "--date", "2026-01-01T00:00:00Z");
  git(origin, "checkout", "-q", "-b", "pr");
  writeTree(origin, { "docs/x.md": "x2\n" });
  git(origin, "commit", "-q", "-am", "pr", "--date", "2026-01-02T00:00:00Z");
  const head = git(origin, "rev-parse", "HEAD").trim();
  git(origin, "update-ref", "refs/pull/7/head", head);
  git(origin, "checkout", "-q", "main");
  writeTree(origin, { "README.md": "b\n" });
  const env = { ...cleanGitEnv(), GIT_COMMITTER_DATE: "2026-01-03T00:00:00Z" };
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-am", "main 1"], { cwd: origin, env });
  const tested = git(origin, "rev-parse", "HEAD").trim();
  writeTree(origin, { "README.md": "c\n" });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-am", "main 2"], { cwd: origin, env: { ...env, GIT_COMMITTER_DATE: "2026-01-05T00:00:00Z" } });
  const root = makeTree({});
  git(root, "clone", "-q", `file://${origin}`, ".");
  return { origin, root, head, tested };
}

test("git: the files on each side of the main CI tested", () => {
  const { root, head, tested } = fixture();
  git(root, "fetch", "-q", "origin", "pull/7/head");
  assert.deepEqual(changedSince(root, head, tested, "origin/main"), { prFiles: ["docs/x.md"], mainFiles: ["README.md"], mainDeleted: [] });
});

test("git: each changed workflow read on its side; ci.yml, what it calls and a deleted one count as everything", () => {
  const ci = "jobs:\n  r:\n    uses: ./.github/workflows/reused.yml\n";
  const root = makeTree({ ".github/workflows/ci.yml": ci, ".github/workflows/reused.yml": "x\n", ".github/workflows/old.yml": "run: just old-run\n" });
  const commit = (msg: string) => {
    git(root, "add", "-A");
    git(root, "commit", "-qm", msg);
    return git(root, "rev-parse", "HEAD").trim();
  };
  git(root, "init", "-q");
  const base = commit("base");
  writeTree(root, { ".github/workflows/fuzz.yml": "steps:\n  - run: nix develop -c just earful-fuzz-run\n", ".github/workflows/reused.yml": "y\n" });
  const head = commit("pull request");
  git(root, "checkout", "-q", base);
  writeTree(root, { ".github/workflows/old.yml": null });
  const main = commit("main");
  const w = workflowsAt(root, [".github/workflows/fuzz.yml", ".github/workflows/reused.yml"], [".github/workflows/old.yml"], head, main);
  assert.deepEqual([...w].sort(), [[".github/workflows/fuzz.yml", ["earful-fuzz-run"]], [".github/workflows/old.yml", null]]);
});

test("the main CI tested is the sha the run recorded, and nothing else", () => {
  assert.equal(testedBase(`${"a".repeat(40)}\n`), "a".repeat(40));
  assert.equal(testedBase(""), null);
  assert.equal(testedBase("not a sha\n"), null);
});

/** Runs the script in `root` with a fake gh: the pull request's head, one CI run (or none), and the base it recorded. */
function cli(root: string, head: string, run: object | null, base: string | null = null) {
  const download = base
    ? `mkdir -p "$7" && echo ${base} > "$7/base.txt"`
    : "echo 'no artifact matches' >&2; exit 1";
  const bin = makeTree({
    "gh": `#!/bin/sh\ncase "$1 $2" in\n  "pr view") echo ${head};;\n  "run list") echo '${JSON.stringify(run ? [{ databaseId: 42, ...run }] : [])}';;\n  "run download") ${download};;\nesac\n`,
  });
  chmodSync(join(bin, "gh"), 0o755);
  return spawnSync("node", [join(import.meta.dirname, "rebase.ts"), "7"], { cwd: root, encoding: "utf8", env: { ...cleanGitEnv(), PATH: `${bin}:${process.env.PATH}` } });
}

test("the command: no rebase for a docs pull request after an unrelated merge, exit 0", () => {
  const { root, head, tested } = fixture();
  const r = cli(root, head, { status: "completed", conclusion: "success" }, tested);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /#7: no rebase needed: main changed 1 file since CI ran/);
});

test("the command: a run that recorded no base asks for a rebase, exit 1", () => {
  const { root, head } = fixture();
  const r = cli(root, head, { status: "completed", conclusion: "success" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /rebase needed: CI did not record the main it tested/);
});

test("the command: CI that has not passed or not run asks for attention, exit 1", () => {
  const { root, head } = fixture();
  assert.match(cli(root, head, null).stdout, /rebase needed: CI has not run on the head/);
  const failed = cli(root, head, { status: "completed", conclusion: "failure" });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /CI on the head ended failure/);
  assert.equal(cli(root, head, { status: "in_progress", conclusion: "" }).status, 1);
});

test("the command refuses anything but a pull request number", () => {
  const r = spawnSync("node", [join(import.meta.dirname, "rebase.ts"), "main"], { encoding: "utf8" });
  assert.equal(r.status, 2);
});

test("CI records the main it tests: the first parent of the merge commit it checked out", () => {
  const { origin, head, tested } = fixture();
  const root = makeTree({});
  git(root, "clone", "-q", `file://${origin}`, ".");
  git(root, "checkout", "-q", tested);
  git(root, "fetch", "-q", "origin", "pull/7/head");
  git(root, "merge", "-q", "--no-ff", "-m", "merge", head);
  recordBase(root, join(root, ".dev/ci-base/base.txt"));
  assert.equal(readFileSync(join(root, ".dev/ci-base/base.txt"), "utf8"), `${tested}\n`);
});

test("every main-red job reports a job it needs that failed or was cancelled, by the jobs' results", () => {
  // `cancelled()` is true only when the whole run was cancelled; a needed job cancelled alone (a timeout, a lost
  // runner) shows only in `needs.*.result`. `always()` keeps main-red from being skipped with that job.
  const condition = "always() && github.event_name == 'push' && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled'))";
  for (const wf of ["ci.yml", "codeql.yml", "scorecard.yml"]) {
    const text = readFileSync(join(repoRoot, ".github/workflows", wf), "utf8");
    const job = text.slice(text.indexOf("\n  main-red:\n"));
    assert.ok(job.length < text.length, `${wf} has a main-red job`);
    const ifs = [...job.split("\n    steps:")[0].matchAll(/^    if: (.*)$/gm)].map((m) => m[1]);
    assert.deepEqual(ifs, [condition], wf);
  }
});
