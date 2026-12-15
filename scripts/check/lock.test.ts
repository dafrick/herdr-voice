// lock-check: every lock file matches its manifest (ADR 0005: builds use the committed lock files unchanged).
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkLock } from "./lock.ts";
import { writeTree } from "../lib/fixture.ts";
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

test("lock-check fails when package.json has no pnpm-lock.yaml", () => {
  const root = goodTree();
  writeTree(root, { "package.json": '{ "name": "x", "private": true }\n' });
  assert.deepEqual(rules(checkLock(root).problems), ["pnpm-lock.yaml: lock.pnpm"]);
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
