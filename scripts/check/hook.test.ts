// The pre-commit hook (design 2c): lefthook runs the fast checks through just, and a failing one stops the commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../lib/fixture.ts";
import { repoRoot } from "../lib/repo.ts";

/** The fast checks design 2c puts in the pre-commit hook, in its order. */
const fastChecks = ["fmt-check", "secrets-check", "adr-check", "docs-check", "module-check", "just-check", "spec-check"];

const config = readFileSync(join(repoRoot, "lefthook.yml"), "utf8");

test("the hook runs exactly the fast checks of design 2c through just", () => {
  const runs = [...config.matchAll(/^\s+run:\s*(.+)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(runs, fastChecks.map((c) => `just ${c}`));
});

test("a failing check stops the commit and is named", () => {
  // A stub justfile: every fast check passes except fmt-check, which fails like a staged format error.
  const recipes = fastChecks.map((c) => `${c}:\n    ${c === "fmt-check" ? "@echo 'Diff in src/lib.rs' && exit 1" : "@true"}\n`);
  const root = makeTree({ "lefthook.yml": config, justfile: recipes.join("\n"), "src/lib.rs": "fn x(){}\n" });
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  git("init", "-q", "-b", "main");
  const install = spawnSync("lefthook", ["install"], { cwd: root, encoding: "utf8" });
  assert.equal(install.status, 0, install.stderr);
  git("add", ".");
  const commit = git("commit", "-q", "-m", "unformatted");
  assert.notEqual(commit.status, 0, "the commit must fail");
  const out = `${commit.stdout}${commit.stderr}`;
  assert.match(out, /🥊 fmt-check/, "fmt-check is named as the failure");
  assert.match(out, /✔️ secrets-check/, "the other checks ran and passed");
  assert.equal(git("rev-parse", "--verify", "-q", "HEAD").status, 1, "nothing was committed");
});
