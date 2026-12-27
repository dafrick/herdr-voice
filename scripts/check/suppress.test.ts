import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMarkers, checkSuppressions, checkUnsafe, denyEntriesWithoutReason } from "./suppress.ts";
import { repoRoot } from "../lib/repo.ts";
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
  assert.match(problems[0].output ?? "", /src\/lib\.rs:8/);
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

// ADR 0027: the engine worker's one `unsafe` block, and `forbid(unsafe_code)` everywhere else.

const pkg = (name: string, extra = "") =>
  `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\nlicense = "Apache-2.0"\npublish = false\n${extra}`;

const forbid = "#![forbid(unsafe_code)]\n";

/** The worker's library root as ADR 0027 allows it, with `before` and `after` around the allowed function. */
const workerLib = (before = "", after = "") => `//! The engine worker.
#![deny(unsafe_code)]
${before}
/// Closes every descriptor above standard error.
#[expect(unsafe_code, reason = "close_range closes by number; ADR 0027")]
#[inline(never)]
pub fn close_inherited_descriptors() -> i32 {
    // SAFETY: the worker's first step, in its only thread, before anything holds an owned descriptor.
    unsafe { libc::close_range(3, u32::MAX, 0) }
}
${after}`;

/**
 * A repo with an Earful workspace: the service (library, binary and an integration test that uses `unsafe`), a
 * script crate, the worker, and a fuzz workspace whose target has no `forbid`.
 */
function earfulTree(files: Record<string, string | null> = {}): string {
  const root = makeTree({
    "modules/earful/Cargo.toml": `[workspace]\nresolver = "3"\nmembers = ["crates/earful", "crates/earful-script", "crates/earful-transcribe"]\n`,
    "modules/earful/crates/earful/Cargo.toml": pkg("earful"),
    "modules/earful/crates/earful/src/lib.rs": `//! The service.\n${forbid}pub mod cli;\n`,
    "modules/earful/crates/earful/src/cli.rs": "//! No attribute needed in a module file.\n",
    "modules/earful/crates/earful/src/main.rs": `${forbid}fn main() {}\n`,
    "modules/earful/crates/earful/tests/x11_clipboard.rs":
      "#[test]\nfn env() {\n    // SAFETY: one thread.\n    unsafe { std::env::set_var(\"A\", \"1\") };\n}\n",
    "modules/earful/crates/earful-script/Cargo.toml": pkg("earful-script"),
    "modules/earful/crates/earful-script/src/lib.rs": `//! Test mode's script.\n${forbid}`,
    "modules/earful/crates/earful-transcribe/Cargo.toml": pkg("earful-transcribe"),
    "modules/earful/crates/earful-transcribe/src/lib.rs": workerLib(),
    "modules/earful/crates/earful-transcribe/src/main.rs": "#![deny(unsafe_code)]\nfn main() {}\n",
    "modules/earful/fuzz/Cargo.toml":
      `${pkg("earful-fuzz")}\n[workspace]\n\n[[bin]]\nname = "frame"\npath = "fuzz_targets/frame.rs"\n`,
    "modules/earful/fuzz/fuzz_targets/frame.rs": "#![no_main]\nfn f() { unsafe {} }\n",
  });
  writeTree(root, files);
  return root;
}

const unsafeFound = (root: string) => checkUnsafe(root).map((p) => `${p.file}:${p.line ?? ""}: ${p.rule}`);
const worker = "modules/earful/crates/earful-transcribe/src/lib.rs";

test("unsafe: passes with the worker's one allowed block, integration tests and fuzz targets left out", () => {
  assert.deepEqual(unsafeFound(earfulTree()), []);
});

test("unsafe: passes without a worker", () => {
  const root = earfulTree({
    "modules/earful/Cargo.toml": `[workspace]\nresolver = "3"\nmembers = ["crates/earful", "crates/earful-script"]\n`,
  });
  assert.deepEqual(unsafeFound(root), []);
});

test("unsafe: comments, strings, character literals and lint names that mention it pass", () => {
  const before = [
    "/// Not unsafe: see `unsafe { }` in the docs.",
    "// unsafe in a line comment",
    "/* unsafe in a block comment /* nested unsafe */ still a comment */",
    'pub const A: &str = "unsafe { } \\" unsafe";',
    'pub const B: &str = r#"unsafe "quoted" unsafe"#;',
    "pub const C: &[u8] = b\"unsafe\";",
    "pub const D: char = '\"';",
    "pub const E: char = '\\'';",
    "pub fn longest<'a>(x: &'a str) -> &'a str { x }",
    "#[deny(unsafe_code)]",
    "pub fn g() {}",
  ].join("\n");
  assert.deepEqual(unsafeFound(earfulTree({ [worker]: workerLib(before) })), []);
});

test("unsafe: the check passes on this repo", () => {
  assert.deepEqual(unsafeFound(repoRoot), []);
});

const fails = (name: string, files: Record<string, string | null>, expected: string[]) =>
  test(`unsafe: fails on ${name}`, () => assert.deepEqual(unsafeFound(earfulTree(files)), expected));

fails("a second block in the allowed function", {
  [worker]: workerLib().replace("    unsafe { libc", "    unsafe { libc::close(3) };\n    unsafe { libc"),
}, [`${worker}:10: suppress.unsafe`]);

fails("a second block in another function", {
  [worker]: workerLib("", "pub fn other() {\n    // SAFETY: none.\n    unsafe {}\n}\n"),
}, [`${worker}:13: suppress.unsafe`]);

fails("an unsafe fn", { [worker]: workerLib("", "pub unsafe fn other() {}\n") }, [`${worker}:11: suppress.unsafe`]);

fails("an unsafe impl", {
  [worker]: workerLib("", "pub struct S;\nunsafe impl Send for S {}\n"),
}, [`${worker}:12: suppress.unsafe`]);

fails("an unsafe extern block", {
  [worker]: workerLib("", 'unsafe extern "C" {\n    fn abs(x: i32) -> i32;\n}\n'),
}, [`${worker}:11: suppress.unsafe`]);

fails("an unsafe attribute", {
  [worker]: workerLib("", "#[unsafe(no_mangle)]\npub extern \"C\" fn f() {}\n"),
}, [`${worker}:11: suppress.unsafe`]);

fails("unsafe in a module file of the worker", {
  [worker]: workerLib("pub mod sys;"),
  "modules/earful/crates/earful-transcribe/src/sys.rs": "pub fn f() {\n    unsafe {}\n}\n",
}, ["modules/earful/crates/earful-transcribe/src/sys.rs:2: suppress.unsafe"]);

fails("a crate-level expect", {
  [worker]: workerLib().replace("#![deny(unsafe_code)]", '#![deny(unsafe_code)]\n#![expect(unsafe_code, reason = "all of it")]'),
}, [`${worker}:3: suppress.unsafe`]);

fails("a module-level expect", {
  [worker]: `#![deny(unsafe_code)]\npub mod sys {\n    #![expect(unsafe_code, reason = "x")]\n    pub fn close_inherited_descriptors() {\n        // SAFETY: x.\n        unsafe {}\n    }\n}\n`,
}, [`${worker}:3: suppress.unsafe`, `${worker}:6: suppress.unsafe`]);

fails("an expect on a module item", {
  [worker]: `#![deny(unsafe_code)]\n#[expect(unsafe_code, reason = "x")]\nmod sys {\n    pub fn close_inherited_descriptors() {\n        // SAFETY: x.\n        unsafe {}\n    }\n}\n`,
}, [`${worker}:2: suppress.unsafe`, `${worker}:6: suppress.unsafe`]);

fails("the suppression moved to another function", {
  [worker]: workerLib().replaceAll("close_inherited_descriptors", "close_all"),
}, [`${worker}:5: suppress.unsafe`, `${worker}:9: suppress.unsafe`]);

fails("a second suppression", {
  [worker]: workerLib("", '#[expect(unsafe_code, reason = "two")]\npub fn close_inherited_descriptors_too() {}\n'),
}, [`${worker}:11: suppress.unsafe`]);

fails("an allow in place of expect, and a block without its SAFETY comment", {
  [worker]: workerLib().replace("#[expect(unsafe_code, reason = \"close_range closes by number; ADR 0027\")]", "#[allow(unsafe_code)]")
    .replace(/ {4}\/\/ SAFETY:.*\n/, ""),
}, [`${worker}:5: suppress.unsafe`, `${worker}:8: suppress.unsafe`]);

fails("a worker root without deny(unsafe_code)", {
  "modules/earful/crates/earful-transcribe/src/main.rs": "fn main() {}\n",
}, ["modules/earful/crates/earful-transcribe/src/main.rs:: suppress.unsafe"]);

fails("a service library root with deny in place of forbid", {
  "modules/earful/crates/earful/src/lib.rs": "//! The service.\n#![deny(unsafe_code)]\npub mod cli;\n",
}, ["modules/earful/crates/earful/src/lib.rs:: suppress.unsafe"]);

fails("forbid only in a comment or a string", {
  "modules/earful/crates/earful/src/lib.rs": '// #![forbid(unsafe_code)]\npub const S: &str = "#![forbid(unsafe_code)]";\n',
}, ["modules/earful/crates/earful/src/lib.rs:: suppress.unsafe"]);

fails("a [[bin]] at its own path without forbid", {
  "modules/earful/crates/earful-script/Cargo.toml": pkg("earful-script", '\n[[bin]]\nname = "x"\npath = "tools/x.rs"\n'),
  "modules/earful/crates/earful-script/tools/x.rs": "fn main() {}\n",
}, ["modules/earful/crates/earful-script/tools/x.rs:: suppress.unsafe"]);

fails("a src/bin/<name>/main.rs without forbid", {
  "modules/earful/crates/earful/src/bin/tool/main.rs": "fn main() {}\n",
}, ["modules/earful/crates/earful/src/bin/tool/main.rs:: suppress.unsafe"]);

fails("a [lib] at its own path without forbid", {
  "modules/earful/crates/earful-script/Cargo.toml": pkg("earful-script", '\n[lib]\npath = "lib/root.rs"\n'),
  "modules/earful/crates/earful-script/src/lib.rs": null,
  "modules/earful/crates/earful-script/lib/root.rs": "//! Moved.\n",
}, ["modules/earful/crates/earful-script/lib/root.rs:: suppress.unsafe"]);
