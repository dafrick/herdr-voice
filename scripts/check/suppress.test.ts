import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMarkers, checkSuppressions, denyEntriesWithoutReason } from "./suppress.ts";
import { makeTree, writeTree } from "../lib/fixture.ts";
import { goodTree, lib } from "../lib/cargo-fixture.ts";

// The markers are built from parts so that this file does not hold a bare marker itself.
const tsExpect = "@ts-" + "expect-error";
const tsIgnore = "@ts-" + "ignore";
const eslint = "eslint-" + "disable";
const gitleaks = "gitleaks" + ":allow";
const fmtSkip = "#[rustfmt" + "::skip]";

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

test("rustfmt's skip attribute needs a comment with the reason on its line or the line above", () => {
  const root = makeTree({
    "ok.rs": `// a table laid out by hand\n${fmtSkip}\nconst T: [u8; 2] = [1,   2];\n${fmtSkip} // aligned columns\nconst U: u8 = 1;\n`,
    "bad.rs": `const A: u8 = 1;\n${fmtSkip}\nconst T: [u8; 2] = [1,   2];\n`,
  });
  assert.deepEqual(found(root), ["bad.rs:2: suppress.reason"]);
});

const denyFound = (text: string) =>
  denyEntriesWithoutReason("deny.toml", text).map((p) => `${p.line}: ${p.message.split(";")[0]}`);

test("deny.toml exception entries with reasons pass", () => {
  const text = `[advisories]
ignore = [
  { id = "RUSTSEC-2099-0001", reason = "not reachable: we never parse untrusted input with it" },
]

[licenses]
allow = ["MIT", "Apache-2.0"]
exceptions = [
  # ring's licence text predates SPDX; reviewed by hand
  { crate = "ring", allow = ["OpenSSL"] },
  { crate = "x", allow = ["MPL-2.0"] }, # only used at build time
]

[bans]
skip = [{ crate = "windows-sys@0.52", reason = "two versions until mio updates" }]
deny = []

[[bans.skip-tree]]
crate = "old"
reason = "dev only"
`;
  assert.deepEqual(denyFound(text), []);
});

test("deny.toml exception entries without a reason fail and name the line", () => {
  const text = `[advisories]
ignore = ["RUSTSEC-2099-0001", { id = "RUSTSEC-2099-0002" }]

[licenses]
exceptions = [
  { crate = "ring", allow = ["OpenSSL"] },
]

[bans]
skip = [
  { crate = "a", reason = "" },
]

[[bans.deny]]
crate = "openssl"
`;
  assert.deepEqual(denyFound(text), [
    "2: advisories.ignore entry without a reason",
    "2: advisories.ignore entry without a reason",
    "6: licenses.exceptions entry without a reason",
    "11: bans.skip entry without a reason",
    "14: bans.deny entry without a reason",
  ]);
});

test("suppress-check reads deny.toml in the tree", () => {
  const root = makeTree({ "deny.toml": '[advisories]\nignore = ["RUSTSEC-2099-0001"]\n' });
  assert.deepEqual(checkSuppressions(root).map((p) => `${p.file}:${p.line}: ${p.rule}`), ["deny.toml:2: suppress.reason"]);
});

test("with markers only, clippy does not run: a Rust suppression without a reason is lint-check's to find", () => {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/src/lib.rs": `${lib}\n/// Unused.\n#[expect(dead_code)]\nfn unused() {}\n`,
  });
  assert.deepEqual(checkSuppressions(root, { rust: false }), []);
});
