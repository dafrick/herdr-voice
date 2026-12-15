// fmt-check and lint-check run cargo on each module's workspace; these tests break one rule at a time
// in a throwaway module and check that the step fails and names the file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFmt, checkLint } from "./rust.ts";
import { writeTree } from "../lib/fixture.ts";
import { goodTree, lib } from "../lib/cargo-fixture.ts";
import { cargoWorkspaces } from "../lib/tools.ts";

const rules = (problems: { file: string; rule: string }[]) => problems.map((p) => `${p.file}: ${p.rule}`);

test("finds the Cargo workspace of each module", () => {
  assert.deepEqual(cargoWorkspaces(goodTree()), ["modules/demo/Cargo.toml"]);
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
