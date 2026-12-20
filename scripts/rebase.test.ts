// rebase-verify (fast-checks design 6): a rebase only when main changed a file the pull request changes, or a path
// every check depends on, since CI ran; and the git and gh wrapper around that decision.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { changedSince, decide, mainAt } from "./rebase.ts";
import { cleanGitEnv, makeTree, writeTree } from "./lib/fixture.ts";

const rust = ["clerical", "earful"];

test("no rebase when main has not moved, or changed only files the pull request leaves alone", () => {
  assert.equal(decide(["README.md"], [], rust).needed, false);
  const v = decide(["docs/a.md"], ["modules/earful/crates/earful/src/lib.rs", "modules/clerical/src/main.rs"], rust);
  assert.equal(v.needed, false);
  assert.match(v.why, /2 files since CI ran, none that/);
});

test("a rebase when main changed a file the pull request changes too", () => {
  const v = decide(["CONTRIBUTING.md", "docs/a.md"], ["CONTRIBUTING.md", "README.md"], rust);
  assert.deepEqual(v, { needed: true, why: "main changed CONTRIBUTING.md since CI ran, and so does the pull request" });
});

test("a rebase when main changed something every check depends on, or a path the mapping does not know", () => {
  assert.match(decide(["README.md"], ["justfile"], rust).why, /main changed justfile since CI ran, which every check depends on/);
  assert.equal(decide(["README.md"], ["modules/earful/Cargo.lock"], rust).needed, true);
  assert.equal(decide(["README.md"], [".github/workflows/ci.yml"], rust).needed, true);
  assert.equal(decide(["README.md"], ["somewhere/new.txt"], rust).needed, true);
  assert.equal(decide(["README.md"], ["scripts/dev.ts"], rust, new Set(["scripts/dev.ts"])).needed, true);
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
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e.invalid", "commit", "-q", "-am", "main 1"], { cwd: origin, env });
  const tested = git(origin, "rev-parse", "HEAD").trim();
  writeTree(origin, { "README.md": "c\n" });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e.invalid", "commit", "-q", "-am", "main 2"], { cwd: origin, env: { ...env, GIT_COMMITTER_DATE: "2026-01-05T00:00:00Z" } });
  const root = makeTree({});
  git(root, "clone", "-q", `file://${origin}`, ".");
  return { origin, root, head, tested };
}

test("git: the main a run tested is the newest first-parent commit before it started; the files on each side", () => {
  const { root, head, tested } = fixture();
  git(root, "fetch", "-q", "origin", "pull/7/head");
  assert.equal(mainAt(root, "origin/main", "2026-01-04T00:00:00Z"), tested);
  assert.deepEqual(changedSince(root, head, tested, "origin/main"), { prFiles: ["docs/x.md"], mainFiles: ["README.md"] });
});

/** Runs the script in `root` with a fake gh: the pull request's head and one CI run (or none). */
function cli(root: string, head: string, run: object | null) {
  const bin = makeTree({
    "gh": `#!/bin/sh\ncase "$1 $2" in\n  "pr view") echo ${head};;\n  "run list") echo '${JSON.stringify(run ? [run] : [])}';;\nesac\n`,
  });
  chmodSync(join(bin, "gh"), 0o755);
  return spawnSync("node", [join(import.meta.dirname, "rebase.ts"), "7"], { cwd: root, encoding: "utf8", env: { ...cleanGitEnv(), PATH: `${bin}:${process.env.PATH}` } });
}

test("the command: no rebase for a docs pull request after an unrelated merge, exit 0", () => {
  const { root, head } = fixture();
  const r = cli(root, head, { createdAt: "2026-01-04T00:00:00Z", status: "completed", conclusion: "success" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /#7: no rebase needed: main changed 1 file since CI ran/);
});

test("the command: CI that has not passed or not run asks for attention, exit 1", () => {
  const { root, head } = fixture();
  assert.match(cli(root, head, null).stdout, /rebase needed: CI has not run on the head/);
  const failed = cli(root, head, { createdAt: "2026-01-04T00:00:00Z", status: "completed", conclusion: "failure" });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /CI on the head ended failure/);
  assert.equal(cli(root, head, { createdAt: "x", status: "in_progress", conclusion: "" }).status, 1);
});

test("the command refuses anything but a pull request number", () => {
  const r = spawnSync("node", [join(import.meta.dirname, "rebase.ts"), "main"], { encoding: "utf8" });
  assert.equal(r.status, 2);
});
