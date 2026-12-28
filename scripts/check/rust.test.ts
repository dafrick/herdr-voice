// fmt-check and lint-check run cargo on each module's workspace; these tests break one rule at a time
// in a throwaway module and check that the step fails and names the file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFmt, checkLint } from "./rust.ts";
import { writeTree } from "../lib/fixture.ts";
import { goodTree, lib, manifest } from "../lib/cargo-fixture.ts";
import { cargoWorkspaces } from "../lib/tools.ts";

const rules = (problems: { file: string; rule: string }[]) => problems.map((p) => `${p.file}: ${p.rule}`);

test("finds the Cargo root of each module, with or without [workspace]", () => {
  const root = goodTree();
  writeTree(root, { "modules/lone/Cargo.toml": '[package]\nname = "lone"\nversion = "0.1.0"\nedition = "2024"\npublish = false\n' });
  assert.deepEqual(cargoWorkspaces(root), ["modules/demo/Cargo.toml", "modules/lone/Cargo.toml"]);
});

test("a module's fuzz workspace is a Cargo root of its own", () => {
  const root = goodTree();
  writeTree(root, { "modules/demo/fuzz/Cargo.toml": '[package]\nname = "demo-fuzz"\nversion = "0.0.0"\nedition = "2024"\npublish = false\n\n[workspace]\n' });
  assert.deepEqual(cargoWorkspaces(root), ["modules/demo/Cargo.toml", "modules/demo/fuzz/Cargo.toml"]);
});

test("a module package without [workspace] is checked too", () => {
  const root = goodTree();
  writeTree(root, {
    "modules/lone/Cargo.toml": '[package]\nname = "lone"\nversion = "0.1.0"\nedition = "2024"\npublish = false\n',
    "modules/lone/src/lib.rs": "pub fn x(){}\n",
  });
  assert.deepEqual(rules(checkFmt(root)), ["modules/lone/Cargo.toml: fmt.rustfmt"]);
});

test("passes on a formatted, lint-free, locked workspace", () => {
  const root = goodTree();
  assert.deepEqual(rules(checkFmt(root)), []);
  assert.deepEqual(rules(checkLint(root)), []);
});

test("fmt-check fails on an unformatted file and names it", () => {
  const root = goodTree();
  writeTree(root, { "modules/demo/src/lib.rs": "pub fn add_one(x:u32)->u32{x+1}\n" });
  const problems = checkFmt(root);
  assert.deepEqual(rules(problems), ["modules/demo/Cargo.toml: fmt.rustfmt"]);
  assert.match(problems[0].output ?? "", /src\/lib\.rs/);
});

test("lint-check fails on a clippy warning and names it", () => {
  const root = goodTree();
  writeTree(root, { "modules/demo/src/lib.rs": "/// Is it empty?\npub fn empty(v: &Vec<u8>) -> bool {\n    v.len() == 0\n}\n" });
  const problems = checkLint(root);
  assert.deepEqual(rules(problems), ["modules/demo/Cargo.toml: lint.clippy"]);
  assert.match(problems[0].output ?? "", /clippy::len_zero|len_zero/);
  assert.match(problems[0].output ?? "", /src\/lib\.rs:3/);
});

test("lint-check fails on a compiler warning too", () => {
  const root = goodTree();
  writeTree(root, { "modules/demo/src/lib.rs": `${lib}\nfn unused() {}\n` });
  assert.deepEqual(rules(checkLint(root)), ["modules/demo/Cargo.toml: lint.clippy"]);
});

test("lint-check also lints code that only builds without a feature", () => {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/Cargo.toml": `${manifest}\n[features]\ntest-mode = []\n`,
    "modules/demo/src/lib.rs": `${lib}\n/// Is it empty?\n#[cfg(not(feature = "test-mode"))]\npub fn empty(v: &Vec<u8>) -> bool {\n    v.len() == 0\n}\n`,
  });
  const problems = checkLint(root);
  assert.deepEqual(rules(problems), ["modules/demo/Cargo.toml: lint.clippy"]);
  assert.match(problems[0].message, /default features/);
  assert.match(problems[0].output ?? "", /src\/lib\.rs:9/);
});
