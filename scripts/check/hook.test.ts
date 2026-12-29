// The git hooks (design 2c, fast-checks design 1): pre-commit runs the fast checks, pre-push runs `just quick-check`,
// both through just,
// and a failure stops the commit or the push.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanGitEnv, makeTree } from "../lib/fixture.ts";
import { repoRoot, walkFiles } from "../lib/repo.ts";

/** The environment for fixture git/lefthook runs: no GIT_* variables (a test run inside a git hook can never reach the
 * outer repository), no LEFTHOOK, and no NODE_TEST_CONTEXT (with it a nested `node --test` runs nothing). */
const env = Object.fromEntries(Object.entries(cleanGitEnv()).filter(([k]) => k !== "LEFTHOOK" && k !== "NODE_TEST_CONTEXT"));

/** The fast checks design 2c puts in the pre-commit hook, in its order. */
// adr-check with --allow-proposed: a Proposed record can be committed and pushed for review; CI's checks refuse it.
const fastChecks = ["fmt-check", "secrets-check", "adr-check --allow-proposed", "docs-check", "module-check", "just-check", "spec-check"];
/** A stub recipe for a fast check (its name, taking any flags) with `body`. */
const stub = (check: string, body: string) => `${check.split(" ")[0]} *flags:\n    ${body}\n`;

/** A fixture repo with the real hook config and the real wrapper (mode and all). */
function hookTree(files: Record<string, string>): string {
  const root = makeTree({ "lefthook.yml": config, ...files });
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(repoRoot, "scripts/hook-env"), join(root, "scripts/hook-env"));
  spawnSync("chmod", ["+x", join(root, "scripts/hook-env")]);
  return root;
}

const config = readFileSync(join(repoRoot, "lefthook.yml"), "utf8");

/** The `run:` lines of one top-level hook section of lefthook.yml. */
function hookRuns(hook: string): string[] {
  const section = config.split(/^(?=\S)/m).find((s) => s.startsWith(`${hook}:`)) ?? "";
  return [...section.matchAll(/^\s+run:\s*(.+)$/gm)].map((m) => m[1].trim());
}

const wrapper = "scripts/hook-env";
/** The recipe of a hook command, checking that it runs through the wrapper that unsets every GIT_* variable. */
function recipeOf(run: string): string {
  assert.ok(run.startsWith(`${wrapper} just `), `${run}: must start with \`${wrapper} just\``);
  return run.slice(`${wrapper} just `.length);
}

test("pre-commit runs exactly the fast checks of design 2c through just, via the hook-env wrapper", () => {
  assert.deepEqual(hookRuns("pre-commit").map(recipeOf), fastChecks);
});

test("pre-push runs just quick-check, which falls back to every check but the journeys, via the hook-env wrapper", () => {
  assert.deepEqual(hookRuns("pre-push").map(recipeOf), ["quick-check --stdin"]);
});

test("hook-env unsets every GIT_* variable, whatever its name, and keeps the rest", () => {
  const r = spawnSync(join(repoRoot, wrapper), ["env"], {
    encoding: "utf8",
    env: { ...env, GIT_DIR: "/x", GIT_CONFIG_PARAMETERS: "'a=b'", GIT_CONFIG_COUNT: "0", GIT_EXEC_PATH: "/y", GIT_AUTHOR_NAME: "n", GIT_EDITOR: "true", GIT_ANYTHING_ELSE: "1", KEEP_ME: "yes" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /^GIT_/m);
  assert.match(r.stdout, /^KEEP_ME=yes$/m);
});

test("a recipe run by the pre-push and pre-commit hooks sees none of git's hook variables, and pre-push passes the refs", () => {
  const dump = "    @env | grep '^GIT_' > {{justfile_directory()}}/seen-$HOOK.txt || true\n";
  const recipes = fastChecks.map((c) => stub(c, "@true")).join("\n").replace("fmt-check *flags:\n    @true\n", `fmt-check *flags:\n${dump.replace("$HOOK", "commit")}`);
  const pushed = "    @cat > {{justfile_directory()}}/pushed.txt\n";
  const root = hookTree({ justfile: `${recipes}\nquick-check *flags:\n${dump.replace("$HOOK", "push")}${pushed}`, "a.txt": "x\n" });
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
  // quick-check gets the pushed refs on stdin: `<local ref> <local sha> <remote ref> <remote sha>` (fast-checks design 2).
  assert.match(readFileSync(join(root, "pushed.txt"), "utf8"), /^refs\/heads\/main [0-9a-f]{40} refs\/heads\/main 0{40}$/m);
  for (const hook of ["commit", "push"]) {
    assert.equal(readFileSync(join(root, `seen-${hook}.txt`), "utf8"), "", `the ${hook} hook leaked git variables`);
  }
});

test("no script test touches an outer repository, even under an exported GIT_DIR", () => {
  const outer = makeTree({});
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: outer, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const tagged = git("tag", "base-tag");
  assert.equal(tagged.status, 0, tagged.stderr);
  const state = () => ["for-each-ref", "config --list", "rev-list --all --count", "tag", "status --short"].map((c) => git(...c.split(" ")).stdout).join("\n--\n");
  const before = state();
  assert.match(before, /core.bare=false/);
  // This file runs the others, so it leaves itself out (it only uses clean environments).
  const files = walkFiles(repoRoot, "scripts").filter((f) => f.endsWith(".test.ts") && f !== "scripts/check/hook.test.ts");
  const run = spawnSync(process.execPath, ["--test", ...files], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...env, GIT_DIR: join(outer, ".git") },
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.match(run.stdout, /^ℹ tests [1-9]\d{2,}$/m, "the nested run ran the tests");
  assert.equal(run.status, 0, run.stdout.slice(-3000) + run.stderr.slice(-3000));
  assert.equal(state(), before, "refs, tags and config (core.bare included) of the outer repo are unchanged");
});

test("a failing just check stops the push", () => {
  const root = hookTree({ justfile: "check:\n    @echo 'check failed: test' && exit 1\n", "a.txt": "x\n" });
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
  const recipes = fastChecks.map((c) => stub(c, c === "fmt-check" ? "@echo 'Diff in src/lib.rs' && exit 1" : "@true"));
  const root = hookTree({ justfile: recipes.join("\n"), "src/lib.rs": "fn x(){}\n" });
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
