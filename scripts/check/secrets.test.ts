import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkSecrets } from "./secrets.ts";
import { makeTree, writeTree, cleanGitEnv } from "../lib/fixture.ts";
import { repoRoot } from "../lib/repo.ts";

// A synthetic GitHub token in the right shape, built at run time so that no token is ever in the repo.
const fakeToken = "ghp" + "_" + "Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6".slice(0, 36);

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    stdio: "ignore",
    env: cleanGitEnv(),
  });
}

/** A git repo with the repo's gitleaks settings and one clean commit. */
function goodRepo(): string {
  const root = makeTree({
    ".gitleaks.toml": readFileSync(join(repoRoot, ".gitleaks.toml"), "utf8"),
    "README.md": "# Fixture\n",
  });
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "first");
  return root;
}

const found = (problems: { file: string; line?: number; rule: string }[]) =>
  problems.map((p) => `${p.file}:${p.line}: ${p.rule}`);

test("passes on a repo without secrets", () => {
  assert.deepEqual(found(checkSecrets(goodRepo())), []);
});

test("fails on a committed token and names the file, line and rule", () => {
  const root = goodRepo();
  writeTree(root, { "config.env": `NAME=demo\nGITHUB_TOKEN=${fakeToken}\n` });
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "add config");
  const problems = checkSecrets(root);
  assert.deepEqual(found(problems), ["config.env:2: secrets.github-pat"]);
  assert.doesNotMatch(problems[0].message, new RegExp(fakeToken), "the token itself is not printed");
});

test("fails on a staged token before it is committed (the pre-commit hook)", () => {
  const root = goodRepo();
  writeTree(root, { "notes.txt": `token: ${fakeToken}\n` });
  git(root, "add", "notes.txt");
  assert.deepEqual(found(checkSecrets(root)), ["notes.txt:1: secrets.github-pat"]);
});

test("fails on a changed tracked file that is not staged yet", () => {
  const root = goodRepo();
  writeTree(root, { "README.md": `# Fixture\n\n${fakeToken}\n` });
  assert.deepEqual(found(checkSecrets(root)), ["README.md:3: secrets.github-pat"]);
});
