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

test("pre-commit runs exactly the fast checks of design 2c through just", () => {
  assert.deepEqual(hookRuns("pre-commit"), fastChecks.map((c) => `just ${c}`));
});

test("pre-push runs the full just check, as CI does", () => {
  assert.deepEqual(hookRuns("pre-push"), ["just check"]);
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
