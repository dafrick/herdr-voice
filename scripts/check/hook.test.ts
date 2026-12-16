// The git hooks (design 2c): pre-commit runs the fast checks, pre-push runs the full `just check`, both through just,
// and a failure stops the commit or the push.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../lib/fixture.ts";
import { repoRoot } from "../lib/repo.ts";

/** The environment for fixture git/lefthook runs: no GIT_* variables, so a test run inside a git hook (pre-push runs
 * `just check`) can never reach the outer repository. */
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && k !== "LEFTHOOK"));

/** The fast checks design 2c puts in the pre-commit hook, in its order. */
const fastChecks = ["fmt-check", "secrets-check", "adr-check", "docs-check", "module-check", "just-check", "spec-check"];

const config = readFileSync(join(repoRoot, "lefthook.yml"), "utf8");

/** The `run:` lines of one top-level hook section of lefthook.yml. */
function hookRuns(hook: string): string[] {
  const section = config.split(/^(?=\S)/m).find((s) => s.startsWith(`${hook}:`)) ?? "";
  return [...section.matchAll(/^\s+run:\s*(.+)$/gm)].map((m) => m[1].trim());
}

/** Every variable git exports to a hook that can point a child process at this repository. */
const hookVars = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"];
const unset = /^env((?: -u GIT_\w+)+) just (.+)$/;

/** The recipe of a hook command, checking that it unsets every hook variable first. */
function recipeOf(run: string): string {
  const m = run.match(unset);
  assert.ok(m, `${run}: must be \`env -u GIT_DIR … just <recipe>\``);
  const unsetVars = [...m[1].matchAll(/-u (GIT_\w+)/g)].map((x) => x[1]);
  for (const v of hookVars) assert.ok(unsetVars.includes(v), `${run}: must unset ${v}`);
  return m[2];
}

test("pre-commit runs exactly the fast checks of design 2c through just, with git's hook variables unset", () => {
  assert.deepEqual(hookRuns("pre-commit").map(recipeOf), fastChecks);
});

test("pre-push runs the full just check, as CI does, with git's hook variables unset", () => {
  assert.deepEqual(hookRuns("pre-push").map(recipeOf), ["check"]);
});

test("a recipe run by the pre-push and pre-commit hooks sees none of git's hook variables", () => {
  const dump = "    @env | grep -E '^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|OBJECT_DIRECTORY|COMMON_DIR)=' > {{justfile_directory()}}/seen-$HOOK.txt || true\n";
  const recipes = fastChecks.map((c) => `${c}:\n    @true\n`).join("\n").replace("fmt-check:\n    @true\n", `fmt-check:\n${dump.replace("$HOOK", "commit")}`);
  const root = makeTree({ "lefthook.yml": config, justfile: `${recipes}\ncheck:\n${dump.replace("$HOOK", "push")}`, "a.txt": "x\n" });
  const remote = makeTree({});
  const git = (cwd: string, ...args: string[]) =>
    spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env });
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", remote);
  const install = spawnSync("lefthook", ["install"], { cwd: root, encoding: "utf8", env });
  assert.equal(install.status, 0, install.stderr);
  git(root, "add", ".");
  const commit = git(root, "commit", "-q", "-m", "x");
  assert.equal(commit.status, 0, `${commit.stdout}${commit.stderr}`);
  const push = git(root, "push", "-q", "origin", "main");
  assert.equal(push.status, 0, `${push.stdout}${push.stderr}`);
  for (const hook of ["commit", "push"]) {
    assert.equal(readFileSync(join(root, `seen-${hook}.txt`), "utf8"), "", `the ${hook} hook leaked git variables`);
  }
});

test("fixture repos do not touch the outer repository, even under an exported GIT_DIR", () => {
  const outer = makeTree({});
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: outer, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const before = git("for-each-ref").stdout + git("config", "--list").stdout;
  const run = spawnSync(process.execPath, ["--test", join(repoRoot, "scripts/release.test.ts")], {
    encoding: "utf8",
    env: { ...env, GIT_DIR: join(outer, ".git") },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(git("for-each-ref").stdout + git("config", "--list").stdout, before, "refs and config of the outer repo are unchanged");
  assert.equal(git("rev-list", "--count", "HEAD").stdout.trim(), "1", "no commit reached the outer repo");
});

test("a failing just check stops the push", () => {
  const root = makeTree({ "lefthook.yml": config, justfile: "check:\n    @echo 'check failed: test' && exit 1\n", "a.txt": "x\n" });
  const remote = makeTree({});
  const git = (cwd: string, ...args: string[]) =>
    spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
      env,
    });
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", remote);
  git(root, "add", "a.txt");
  assert.equal(git(root, "commit", "-q", "--no-verify", "-m", "x").status, 0);
  const install = spawnSync("lefthook", ["install"], { cwd: root, encoding: "utf8", env });
  assert.equal(install.status, 0, install.stderr);
  const push = git(root, "push", "-q", "origin", "main");
  assert.notEqual(push.status, 0, "the push must fail");
  assert.equal(git(remote, "rev-parse", "--verify", "-q", "main").status, 1, "nothing reached the remote");
});

test("a failing check stops the commit and is named", () => {
  // A stub justfile: every fast check passes except fmt-check, which fails like a staged format error.
  const recipes = fastChecks.map((c) => `${c}:\n    ${c === "fmt-check" ? "@echo 'Diff in src/lib.rs' && exit 1" : "@true"}\n`);
  const root = makeTree({ "lefthook.yml": config, justfile: recipes.join("\n"), "src/lib.rs": "fn x(){}\n" });
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      encoding: "utf8",
      env,
    });
  git("init", "-q", "-b", "main");
  const install = spawnSync("lefthook", ["install"], { cwd: root, encoding: "utf8", env });
  assert.equal(install.status, 0, install.stderr);
  git("add", ".");
  const commit = git("commit", "-q", "-m", "unformatted");
  assert.notEqual(commit.status, 0, "the commit must fail");
  const out = `${commit.stdout}${commit.stderr}`;
  assert.match(out, /🥊 fmt-check/, "fmt-check is named as the failure");
  assert.match(out, /✔️ secrets-check/, "the other checks ran and passed");
  assert.equal(git("rev-parse", "--verify", "-q", "HEAD").status, 1, "nothing was committed");
});
