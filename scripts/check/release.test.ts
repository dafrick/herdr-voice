// release-features-check: cargo tree over a fixture crate whose release features do or do not turn on test-mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRelease, testOnlyLines } from "./release.ts";
import { writeTree } from "../lib/fixture.ts";
import { goodTree, manifest } from "../lib/cargo-fixture.ts";

/** A repo whose `demo` crate has a `test-mode` and a `vulkan` feature, with `features` as its feature table. */
function treeWith(features: string): string {
  const root = goodTree();
  writeTree(root, { "modules/demo/Cargo.toml": manifest.replace("[workspace]", `[features]\n${features}\n[workspace]`) });
  return root;
}

const opts = { manifest: "modules/demo/Cargo.toml", pkg: "demo" };
const rules = (problems: { rule: string }[]) => problems.map((p) => p.rule);

test("passes when no release feature set turns on test-mode", () => {
  const root = treeWith('default = []\nvulkan = []\ntest-mode = []\n');
  assert.deepEqual(rules(checkRelease(root, opts)), []);
});

test("fails when the default features include test-mode", () => {
  const root = treeWith('default = ["test-mode"]\nvulkan = []\ntest-mode = []\n');
  const problems = checkRelease(root, opts);
  assert.deepEqual(rules(problems), ["release.test-mode", "release.test-mode"]);
  assert.match(problems[0].message, /default features/);
  assert.match(problems[0].message, /test-mode/);
});

test("fails when a release feature pulls test-mode in", () => {
  const root = treeWith('default = []\nvulkan = ["test-mode"]\ntest-mode = []\n');
  const problems = checkRelease(root, opts);
  assert.deepEqual(rules(problems), ["release.test-mode"]);
  assert.match(problems[0].message, /vulkan/);
});

test("fails when cargo tree cannot resolve a feature set", () => {
  const root = treeWith("test-mode = []\n");
  assert.deepEqual(rules(checkRelease(root, opts)), ["release.tree"]);
});

test("finds the feature and the WAV reader in tree output", () => {
  const tree = 'earful v0.0.0 (/x)\nearful feature "default" (command-line)\nearful feature "test-mode" (command-line)\nhound v3.5.1\nhound feature "default"\nserde v1.0.0\n';
  assert.deepEqual(testOnlyLines(tree), ['earful feature "test-mode" (command-line)', "hound v3.5.1"]);
  assert.deepEqual(testOnlyLines("serde v1.0.0\nshound v1.0.0\n"), []);
});
