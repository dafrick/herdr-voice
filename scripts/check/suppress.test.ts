import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMarkers, checkSuppressions } from "./suppress.ts";
import { makeTree, writeTree } from "../lib/fixture.ts";
import { goodTree, lib } from "../lib/cargo-fixture.ts";

// The markers are built from parts so that this file does not hold a bare marker itself.
const tsExpect = "@ts-" + "expect-error";
const tsIgnore = "@ts-" + "ignore";
const eslint = "eslint-" + "disable";
const gitleaks = "gitleaks" + ":allow";

const found = (root: string) => checkMarkers(root).map((p) => `${p.file}:${p.line}: ${p.rule}`);

test("passes on markers that give a reason", () => {
  const root = makeTree({
    "a.ts": `// ${tsExpect} the fixture is deliberately wrong\nconst x: number = "1";\n`,
    "b.js": `/* ${eslint}-next-line no-console -- the CLI prints to the terminal */\n`,
    "c.toml": `token = "abc" # ${gitleaks} -- synthetic value for a test\n`,
    "d.ts": `// ${eslint} -- generated file\n`,
    "e.ts": `/* ${tsIgnore} older Node types lack this */\n`,
  });
  assert.deepEqual(found(root), []);
});

test("fails on markers without a reason and names the line", () => {
  const root = makeTree({
    "a.ts": `const ok = 1;\n// ${tsExpect}\nconst x: number = "1";\n`,
    "b.js": `/* ${eslint}-next-line no-console */\n`,
    "c.toml": `token = "abc" # ${gitleaks}\n`,
    "d.ts": `// ${eslint}-line no-console --   \n`,
    "e.ts": `/* ${tsIgnore} */\n`,
  });
  assert.deepEqual(found(root), [
    "a.ts:2: suppress.reason",
    "b.js:1: suppress.reason",
    "c.toml:1: suppress.reason",
    "d.ts:1: suppress.reason",
    "e.ts:1: suppress.reason",
  ]);
});

test("ignores Markdown, which only talks about the markers", () => {
  const root = makeTree({ "CONTRIBUTING.md": `Use \`${tsExpect}\` with a reason.\n` });
  assert.deepEqual(found(root), []);
});

test("passes on #[expect] with a reason", () => {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/src/lib.rs": `${lib}\n/// Unwraps.\n#[expect(clippy::unwrap_used, reason = "a test of the check")]\n#[must_use]\npub fn first(v: &[u8]) -> u8 {\n    *v.first().unwrap()\n}\n`,
  });
  assert.deepEqual(checkSuppressions(root).map((p) => p.rule), []);
});

test("fails on #[allow(clippy::unwrap_used)] with no reason and names the line", () => {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/src/lib.rs": `${lib}\n/// Unwraps.\n#[allow(clippy::unwrap_used)]\npub fn first(v: &[u8]) -> u8 {\n    *v.first().unwrap()\n}\n`,
  });
  const problems = checkSuppressions(root);
  assert.deepEqual(problems.map((p) => `${p.file}: ${p.rule}`), ["modules/demo/Cargo.toml: suppress.rust"]);
  assert.match(problems[0].output ?? "", /src\/lib\.rs:7/);
  assert.match(problems[0].output ?? "", /allow_attributes/);
});

test("fails on #[expect] without a reason", () => {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/src/lib.rs": `${lib}\n/// Unused.\n#[expect(dead_code)]\nfn unused() {}\n`,
  });
  const problems = checkSuppressions(root);
  assert.deepEqual(problems.map((p) => p.rule), ["suppress.rust"]);
  assert.match(problems[0].output ?? "", /allow_attributes_without_reason/);
});
