// lock-check: every lock file matches its manifest (ADR 0005: builds use the committed lock files unchanged).
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkLock, pnpmFailure } from "./lock.ts";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree, writeTree, cleanGitEnv } from "../lib/fixture.ts";
import { goodTree, manifest } from "../lib/cargo-fixture.ts";

const rules = (problems: { file: string; rule: string }[]) => problems.map((p) => `${p.file}: ${p.rule}`);

test("passes when every lock file is up to date", () => {
  assert.deepEqual(rules(checkLock(goodTree()).problems), []);
});

test("lock-check fails when Cargo.toml changed without Cargo.lock", () => {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/Cargo.toml": manifest.replace("[workspace]", '[dependencies]\nhelper = { path = "helper" }\n\n[workspace]'),
    "modules/demo/helper/Cargo.toml": '[package]\nname = "helper"\nversion = "0.1.0"\nedition = "2024"\npublish = false\n',
    "modules/demo/helper/src/lib.rs": "",
  });
  const problems = checkLock(root).problems;
  assert.deepEqual(rules(problems), ["modules/demo/Cargo.lock: lock.cargo"]);
  assert.match(problems[0].message, /cargo update|cargo generate-lockfile|out of date/);
});

test("lock-check fails when a workspace has no Cargo.lock", () => {
  const root = goodTree();
  writeTree(root, { "modules/demo/Cargo.lock": null });
  assert.deepEqual(rules(checkLock(root).problems), ["modules/demo/Cargo.lock: lock.cargo"]);
});

const emptyPnpmLock = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n";

test("passes on a package.json whose pnpm-lock.yaml matches", () => {
  const root = goodTree();
  writeTree(root, { "package.json": '{ "name": "x", "private": true }\n', "pnpm-lock.yaml": emptyPnpmLock });
  assert.deepEqual(rules(checkLock(root).problems), []);
});

test("lock-check fails when package.json changed without pnpm-lock.yaml", () => {
  const root = goodTree();
  writeTree(root, {
    "package.json": '{ "name": "x", "private": true, "devDependencies": { "left-pad": "1.3.0" } }\n',
    "pnpm-lock.yaml": emptyPnpmLock,
  });
  assert.deepEqual(rules(checkLock(root).problems), ["pnpm-lock.yaml: lock.pnpm"]);
});

// The repo's own pnpm files: a lock with entries whose registry metadata (some for other platforms) a fresh cache lacks.
const repoPnpm = (): Record<string, string> =>
  Object.fromEntries(
    ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "modules/earful/clients/ts/package.json"].map((f) => [
      f,
      readFileSync(join(import.meta.dirname, "../..", f), "utf8"),
    ]),
  );

/** Runs `body` with an empty pnpm cache, as on a CI runner where no `pnpm install` ran yet (#101). */
function withEmptyPnpmCache<T>(body: () => T): T {
  const saved = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = makeTree({});
  try {
    return body();
  } finally {
    if (saved === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = saved;
  }
}

test("an up-to-date pnpm-lock.yaml passes with an empty pnpm cache", () => {
  const root = goodTree();
  writeTree(root, repoPnpm());
  assert.deepEqual(rules(withEmptyPnpmCache(() => checkLock(root).problems)), []);
});

test("a pnpm-lock.yaml out of date fails as out of date with an empty pnpm cache", () => {
  const root = goodTree();
  const files = repoPnpm();
  files["package.json"] = files["package.json"].replace('"typescript": ', '"left-pad": "1.3.0",\n    "typescript": ');
  writeTree(root, files);
  const problems = withEmptyPnpmCache(() => checkLock(root).problems);
  assert.deepEqual(rules(problems), ["pnpm-lock.yaml: lock.pnpm"]);
  assert.match(problems[0].message, /out of date with package\.json/);
});

test("pnpm's missing offline metadata is a cache miss, never an out-of-date lock", () => {
  const miss = "Error: ERR_PNPM_META_FETCH_FAIL\n  ╰─▶ ERR_PNPM_NO_OFFLINE_META: Failed to resolve playwright-core in package mirror";
  assert.equal(pnpmFailure(miss), "cache-miss");
  const drift = "Error: ERR_PNPM_OUTDATED_LOCKFILE\n  ╰─▶ Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not up to date";
  assert.equal(pnpmFailure(drift), "out-of-date");
  assert.equal(pnpmFailure("Error: ERR_PNPM_SOMETHING_ELSE"), "other");
});

test("lock-check fails when package.json has no pnpm-lock.yaml", () => {
  const root = goodTree();
  writeTree(root, { "package.json": '{ "name": "x", "private": true }\n' });
  assert.deepEqual(rules(checkLock(root).problems), ["package.json: lock.pnpm"]);
});

test("lock-check fails when flake.nix has no flake.lock", () => {
  const root = goodTree();
  writeTree(root, { "flake.nix": "{ outputs = _: { }; }\n" });
  assert.deepEqual(rules(checkLock(root).problems), ["flake.lock: lock.flake"]);
});

test("lock-check fails when flake.nix gained an input that flake.lock lacks", () => {
  const root = goodTree();
  writeTree(root, {
    "flake.nix": '{ inputs.dep.url = "path:./dep"; outputs = _: { }; }\n',
    "flake.lock": '{\n  "nodes": {\n    "root": {}\n  },\n  "root": "root",\n  "version": 7\n}\n',
    "dep/flake.nix": "{ outputs = _: { }; }\n",
  });
  const problems = checkLock(root).problems;
  assert.deepEqual(rules(problems), ["flake.lock: lock.flake"]);
  assert.match(problems[0].output ?? "", /lock file changes/);
});

test("lock-check fails on a nested package.json with no lock file in its folder or above", () => {
  const root = goodTree();
  writeTree(root, { "modules/demo/clients/ts/package.json": '{ "name": "client", "private": true }\n' });
  assert.deepEqual(rules(checkLock(root).problems), ["modules/demo/clients/ts/package.json: lock.pnpm"]);
});

test("a lock file in a parent folder covers a nested package.json", () => {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/package.json": '{ "name": "x", "private": true }\n',
    "modules/demo/pnpm-lock.yaml": emptyPnpmLock,
    "modules/demo/clients/ts/package.json": '{ "name": "client", "private": true }\n',
    "modules/demo/clients/ts/x-pnpm-lock.yaml": "not a lock file\n",
  });
  assert.deepEqual(rules(checkLock(root).problems), []);
});

test("lock-check fails on a lock file git does not track", () => {
  const root = goodTree();
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      stdio: "ignore",
      env: cleanGitEnv(),
    });
  git("init", "-q", "-b", "main");
  git("add", "modules/demo/Cargo.toml", "modules/demo/src");
  assert.deepEqual(rules(checkLock(root).problems), ["modules/demo/Cargo.lock: lock.untracked"]);
  git("add", "modules/demo/Cargo.lock");
  assert.deepEqual(rules(checkLock(root).problems), []);
});

test("without nix, flake.lock is a note locally and a failure in CI", () => {
  const root = makeTree({ "flake.nix": "{ outputs = _: { }; }\n", "flake.lock": "{}\n" });
  const saved = { path: process.env.PATH, ci: process.env.CI };
  process.env.PATH = join(root, "no-tools-here");
  try {
    delete process.env.CI;
    const local = checkLock(root);
    assert.deepEqual(rules(local.problems), []);
    assert.match(local.notes.join("\n"), /flake\.lock: lock\.flake: skipped locally: nix not found/);
    process.env.CI = "true";
    assert.deepEqual(rules(checkLock(root).problems), ["flake.lock: lock.flake"]);
  } finally {
    process.env.PATH = saved.path;
    if (saved.ci === undefined) delete process.env.CI;
    else process.env.CI = saved.ci;
  }
});
