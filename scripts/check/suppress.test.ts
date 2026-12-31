import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMarkers, checkSuppressions, checkUnsafe, denyEntriesWithoutReason } from "./suppress.ts";
import { repoRoot } from "../lib/repo.ts";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeTree, writeTree } from "../lib/fixture.ts";
import { goodTree, lib } from "../lib/cargo-fixture.ts";

// The markers are built from parts so that this file does not hold a bare marker itself.
const tsExpect = "@ts-" + "expect-error";
const tsIgnore = "@ts-" + "ignore";
const eslint = "eslint-" + "disable";
const gitleaks = "gitleaks" + ":allow";
const fmtSkip = "#[rustfmt" + "::skip]";
const zizmor = "zizmor" + ": ignore[dangerous-triggers]";

const found = (root: string) => checkMarkers(root).map((p) => `${p.file}:${p.line}: ${p.rule}`);

test("passes on markers that give a reason", () => {
  const root = makeTree({
    "a.ts": `// ${tsExpect} the fixture is deliberately wrong\nconst x: number = "1";\n`,
    "b.js": `/* ${eslint}-next-line no-console -- the CLI prints to the terminal */\n`,
    "c.toml": `token = "abc" # ${gitleaks} -- synthetic value for a test\n`,
    "d.ts": `// ${eslint} -- generated file\n`,
    "e.ts": `/* ${tsIgnore} older Node types lack this */\n`,
    "f.yml": `on:\n  # ${zizmor} -- checks out nothing\n  pull_request_target:\n`,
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
    "f.yml": `on:\n  # ${zizmor}\n  pull_request_target:\n`,
  });
  assert.deepEqual(found(root), [
    "a.ts:2: suppress.reason",
    "b.js:1: suppress.reason",
    "c.toml:1: suppress.reason",
    "d.ts:1: suppress.reason",
    "e.ts:1: suppress.reason",
    "f.yml:2: suppress.reason",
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

// The review of #204: ways around the rules above that compile and pass clippy.

const W = "modules/earful/crates/earful-transcribe";
const evilFn = '#[expect(unsafe_code, reason = "x")]\npub fn evil() -> u8 {\n    // SAFETY: x.\n    unsafe { core::ptr::read_volatile(&1u8) }\n}\n';
const members = (...more: string[]) =>
  `[workspace]\nresolver = "3"\nmembers = ${JSON.stringify(["crates/earful", "crates/earful-script", "crates/earful-transcribe", ...more])}\n`;

/** Fails when any expected problem is missing; other problems the same code causes may come with them. */
const failsWith = (name: string, setup: () => string, expected: string[]) =>
  test(`unsafe: fails on ${name}`, () => {
    const got = unsafeFound(setup());
    for (const e of expected) assert.ok(got.includes(e), `${e} not in ${JSON.stringify(got)}`);
  });

failsWith("a #[path] module in the worker, and the file it names", () => earfulTree({
  [`${W}/src/lib.rs`]: workerLib('#[path = "../extra/evil.rs"]\npub mod evil;'),
  [`${W}/extra/evil.rs`]: evilFn,
}), [`${W}/src/lib.rs:3: suppress.unsafe`]);

failsWith("include! of a file that is not .rs", () => earfulTree({
  [`${W}/src/lib.rs`]: workerLib('include!("evil.inc");'),
  [`${W}/src/evil.inc`]: evilFn,
}), [`${W}/src/lib.rs:3: suppress.unsafe`]);

failsWith("include_str! and include_bytes!", () => earfulTree({
  [`${W}/src/lib.rs`]: workerLib('pub const A: &str = include_str!("a.txt");', 'pub const B: &[u8] = include_bytes ! ("a.txt");\n'),
}), [`${W}/src/lib.rs:3: suppress.unsafe`, `${W}/src/lib.rs:11: suppress.unsafe`]);

failsWith("a symlink in the worker's package", () => {
  const root = earfulTree({ [`${W}/src/lib.rs`]: workerLib("pub mod evil;"), [`${W}/extra/evil.rs`]: "//! Linked.\n" });
  symlinkSync("../extra/evil.rs", join(root, W, "src/evil.rs"));
  return root;
}, [`${W}/src/evil.rs:: suppress.unsafe`]);

failsWith("a build script in the worker", () => earfulTree({
  [`${W}/Cargo.toml`]: pkg("earful-transcribe", 'build = "build.rs"\n'),
  [`${W}/build.rs`]: `${forbid}fn main() {}\n`,
}), [`${W}/build.rs:: suppress.unsafe`]);

failsWith("a build.rs that cargo finds without build = …", () => earfulTree({
  [`${W}/build.rs`]: `${forbid}fn main() {}\n`,
}), [`${W}/build.rs:: suppress.unsafe`]);

failsWith("forbid only in a nested module, and the unsafe block it lets through", () => earfulTree({
  "modules/earful/crates/earful/src/lib.rs":
    "//! S.\nmod m {\n    #![forbid(unsafe_code)]\n}\npub fn evil() -> u8 {\n    // SAFETY: x.\n    unsafe { core::ptr::read_volatile(&1u8) }\n}\n",
}), ["modules/earful/crates/earful/src/lib.rs:: suppress.unsafe", "modules/earful/crates/earful/src/lib.rs:7: suppress.unsafe"]);

failsWith("forbid only in a macro's body", () => earfulTree({
  "modules/earful/crates/earful/src/lib.rs": "//! S.\nmacro_rules! f { () => { #![forbid(unsafe_code)] } }\n",
}), ["modules/earful/crates/earful/src/lib.rs:: suppress.unsafe"]);

failsWith("macro_rules! in the allowed function", () => earfulTree({
  [`${W}/src/lib.rs`]: workerLib().replace(
    "    // SAFETY: the worker's",
    "    macro_rules! u {\n        ($e:expr) => {\n            $e\n        };\n    }\n    // SAFETY: the worker's",
  ),
}), [`${W}/src/lib.rs:8: suppress.unsafe`]);

failsWith("an exported macro that carries unsafe in a forbid crate", () => earfulTree({
  "modules/earful/crates/earful/src/lib.rs":
    `//! S.\n${forbid}#[macro_export]\nmacro_rules! rd {\n    ($e:expr) => {\n        // SAFETY: x.\n        unsafe { core::ptr::read_volatile($e) }\n    };\n}\n`,
}), ["modules/earful/crates/earful/src/lib.rs:7: suppress.unsafe"]);

failsWith("unsafe in another package's module file", () => earfulTree({
  "modules/earful/crates/earful/src/cli.rs": "//! C.\npub fn f() {\n    unsafe {}\n}\n",
}), ["modules/earful/crates/earful/src/cli.rs:3: suppress.unsafe"]);

failsWith("a worker dependency on a workspace proc-macro package, even through another member", () => earfulTree({
  "modules/earful/Cargo.toml": members("crates/pm"),
  "modules/earful/crates/pm/Cargo.toml": pkg("pm", "\n[lib]\nproc-macro = true\n"),
  "modules/earful/crates/pm/src/lib.rs": `//! P.\n${forbid}`,
  "modules/earful/crates/earful-script/Cargo.toml": pkg("earful-script", '\n[dependencies]\npm = { path = "../pm" }\n'),
  [`${W}/Cargo.toml`]: pkg("earful-transcribe", '\n[dependencies]\nearful-script = { path = "../earful-script" }\n'),
}), [`${W}/Cargo.toml:: suppress.unsafe`]);

failsWith("a path dependency that is not a workspace member", () => earfulTree({
  "modules/earful/Cargo.toml": members() + 'exclude = ["crates/evil"]\n',
  "modules/earful/crates/evil/Cargo.toml": pkg("evil"),
  "modules/earful/crates/evil/src/lib.rs": "pub fn f() {\n    unsafe {}\n}\n",
  "modules/earful/crates/earful/Cargo.toml": pkg("earful", '\n[dependencies]\nevil = { path = "../evil" }\n'),
}), ["modules/earful/crates/earful/Cargo.toml:: suppress.unsafe"]);

test("unsafe: passes with forbid after a shebang, comments and other inner attributes, and member path dependencies", () => {
  const root = earfulTree({
    "modules/earful/crates/earful/src/main.rs": `#!/usr/bin/env run-cargo-script\n//! Doc.\n/* note */\n#![doc = "x"]\n#![forbid(clippy::unwrap_used, unsafe_code)]\nfn main() {}\n`,
    [`${W}/Cargo.toml`]: pkg("earful-transcribe", '\n[dependencies]\nearful-script = { path = "../earful-script" }\n'),
    [`${W}/README.md`]: "Not code: unsafe { }\n",
    [`${W}/tests/sandbox.rs`]: "#[test]\nfn t() {\n    // SAFETY: x.\n    unsafe {}\n}\n",
  });
  assert.deepEqual(unsafeFound(root), []);
});

// The second review of #204: roots and files the walk skipped, and include!/#[path] outside the worker.

const MAC = "#[macro_export]\nmacro_rules! rd {\n    ($e:expr) => {\n        // SAFETY: x.\n        unsafe { core::ptr::read_volatile($e) }\n    };\n}\n";
const S = "modules/earful/crates/earful";

failsWith("N1: the worker's library root under tests/", () => earfulTree({
  [`${W}/Cargo.toml`]: pkg("earful-transcribe", '\n[lib]\npath = "tests/lib.rs"\n'),
  [`${W}/src/lib.rs`]: null,
  [`${W}/tests/lib.rs`]: workerLib() + evilFn,
}), [`${W}/tests/lib.rs:11: suppress.unsafe`, `${W}/tests/lib.rs:14: suppress.unsafe`]);

failsWith("N2: a worker binary root under examples/", () => earfulTree({
  [`${W}/Cargo.toml`]: pkg("earful-transcribe", '\n[[bin]]\nname = "w"\npath = "examples/w.rs"\n'),
  [`${W}/examples/w.rs`]: `#![deny(unsafe_code)]\n${evilFn}fn main() {}\n`,
}), [`${W}/examples/w.rs:5: suppress.unsafe`]);

failsWith("N3: a worker module folder that holds a stray Cargo.toml", () => earfulTree({
  [`${W}/src/lib.rs`]: workerLib("pub mod evil;"),
  [`${W}/src/evil/Cargo.toml`]: "# not a package\n",
  [`${W}/src/evil/mod.rs`]: evilFn,
}), [`${W}/src/evil/mod.rs:4: suppress.unsafe`]);

failsWith("N4: a service module folder that holds a stray Cargo.toml", () => earfulTree({
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}pub mod m;\n`,
  [`${S}/src/m/Cargo.toml`]: "",
  [`${S}/src/m/mod.rs`]: MAC,
}), [`${S}/src/m/mod.rs:5: suppress.unsafe`]);

failsWith("N5: include! in the service", () => earfulTree({
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}include!("m.inc");\n`,
  [`${S}/src/m.inc`]: MAC,
}), [`${S}/src/lib.rs:3: suppress.unsafe`]);

failsWith("N6: a #[path] module in the service that names a file under tests/", () => earfulTree({
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}#[path = "../tests/m.rs"]\nmod m;\n`,
  [`${S}/tests/m.rs`]: MAC,
}), [`${S}/tests/m.rs:5: suppress.unsafe`]);

failsWith("N7: a service build script's output brought in with include!", () => earfulTree({
  [`${S}/Cargo.toml`]: pkg("earful", 'build = "build.rs"\n'),
  [`${S}/build.rs`]: `${forbid}fn main() {}\n`,
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}include!(concat!(env!("OUT_DIR"), "/m.rs"));\n`,
}), [`${S}/src/lib.rs:3: suppress.unsafe`]);

failsWith("N8: the service's library root under examples/", () => earfulTree({
  [`${S}/Cargo.toml`]: pkg("earful", '\n[lib]\npath = "examples/lib.rs"\n'),
  [`${S}/src/lib.rs`]: null,
  [`${S}/examples/lib.rs`]: `//! S.\n${forbid}${MAC}`,
}), [`${S}/examples/lib.rs:7: suppress.unsafe`]);

failsWith("a #[path] module inside an inline module, or not on a mod item", () => earfulTree({
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}mod a {\n    #[path = "x.rs"]\n    mod x;\n}\n#[path = "x.rs"]\nfn f() {}\n`,
  [`${S}/src/x.rs`]: "",
}), [`${S}/src/lib.rs:4: suppress.unsafe`, `${S}/src/lib.rs:7: suppress.unsafe`]);

failsWith("a #[path] module with out-of-line modules of its own", () => earfulTree({
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}#[path = "../extra/m.rs"]\nmod m;\n`,
  [`${S}/extra/m.rs`]: "mod n;\n",
}), [`${S}/extra/m.rs:: suppress.unsafe`]);

failsWith("include_str! of code in the worker", () => earfulTree({
  [`${W}/src/lib.rs`]: workerLib('pub const A: &str = include_str!("a.md");'),
}), [`${W}/src/lib.rs:3: suppress.unsafe`]);

failsWith("a worker dev-dependency on a workspace proc-macro package", () => earfulTree({
  "modules/earful/Cargo.toml": members("crates/pm"),
  "modules/earful/crates/pm/Cargo.toml": pkg("pm", "\n[lib]\nproc-macro = true\n"),
  "modules/earful/crates/pm/src/lib.rs": `//! P.\n${forbid}`,
  [`${W}/Cargo.toml`]: pkg("earful-transcribe", '\n[dev-dependencies]\npm = { path = "../pm" }\n'),
}), [`${W}/Cargo.toml:: suppress.unsafe`]);

failsWith("a [patch] path that is not a workspace member", () => earfulTree({
  "modules/earful/Cargo.toml": members() + 'exclude = ["vendor/serde"]\n\n[patch.crates-io]\nserde = { path = "vendor/serde" }\n',
  "modules/earful/vendor/serde/Cargo.toml": pkg("serde"),
  "modules/earful/vendor/serde/src/lib.rs": "",
}), ["modules/earful/Cargo.toml:: suppress.unsafe"]);

test("unsafe: passes on forbid after docs and cfg_attr, a nested member, a Markdown doc include, the worker's tests and a #[cfg(test)] #[path] module", () => {
  const root = earfulTree({
    "modules/earful/Cargo.toml": members("crates/earful/sub"),
    [`${S}/src/lib.rs`]: `#!/usr/bin/env run-cargo-script\n//! S, not unsafe.\n/*! more */\n#![cfg_attr(docsrs, feature(doc_cfg))]\n#![forbid(\n    unsafe_code,\n    missing_docs,\n)]\npub mod cli;\n/// Shared with the tests.\n#[cfg(test)]\n#[path = "../tests/common/hang.rs"]\npub(crate) mod hang;\n/// No unsafe here.\npub fn f() -> &'static str {\n    include_str!("../tests/models.json")\n}\n`,
    [`${S}/tests/common/hang.rs`]: "//! Hang.\npub const CEILING: u32 = 1;\n",
    [`${S}/tests/models.json`]: "{}\n",
    [`${S}/sub/Cargo.toml`]: pkg("sub"),
    [`${S}/sub/src/lib.rs`]: `//! Sub.\n${forbid}`,
    [`${W}/src/lib.rs`]: workerLib().replace("#![deny(unsafe_code)]", '#![doc = include_str!("../README.md")]\n#![deny(unsafe_code)]'),
    [`${W}/README.md`]: "Worker.\n",
    [`${W}/tests/t.rs`]: "#[test]\nfn t() {\n    // SAFETY: x\n    unsafe { std::env::set_var(\"A\", \"1\") };\n}\n",
  });
  assert.deepEqual(unsafeFound(root), []);
});

// The third review of #204: other targets' roots inside a shipped folder, nested members, a renamed include! and
// #[path] inside cfg_attr.

failsWith("N9: a test target's root that the worker's library also compiles as a module", () => earfulTree({
  [`${W}/Cargo.toml`]: pkg("earful-transcribe", '\n[[test]]\nname = "e"\npath = "src/evil.rs"\n'),
  [`${W}/src/lib.rs`]: workerLib("pub mod evil;"),
  [`${W}/src/evil.rs`]: evilFn,
}), [`${W}/src/evil.rs:4: suppress.unsafe`]);

failsWith("N9: an example target's root that the service also compiles as a module", () => earfulTree({
  [`${S}/Cargo.toml`]: pkg("earful", '\n[[example]]\nname = "m"\npath = "src/m.rs"\n'),
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}pub mod m;\n`,
  [`${S}/src/m.rs`]: `${MAC}fn main() {}\n`,
}), [`${S}/src/m.rs:5: suppress.unsafe`]);

failsWith("N10: a workspace member inside another package's source folder", () => earfulTree({
  "modules/earful/Cargo.toml": members("crates/earful-transcribe/src/evil"),
  [`${W}/src/lib.rs`]: workerLib("pub mod evil;"),
  [`${W}/src/evil/Cargo.toml`]: pkg("evilmember"),
  [`${W}/src/evil/src/lib.rs`]: `//! E.\n${forbid}`,
  [`${W}/src/evil/mod.rs`]: evilFn,
}), [`${W}/src/evil:: suppress.unsafe`]);

failsWith("N11: include! renamed by a use in the service", () => earfulTree({
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}use core::include as inc;\ninc!("m.inc");\n`,
  [`${S}/src/m.inc`]: MAC,
}), [`${S}/src/lib.rs:3: suppress.unsafe`]);

failsWith("N11: include! renamed by a use in the worker", () => earfulTree({
  [`${W}/src/lib.rs`]: workerLib('use core::include as inc;\ninc!("evil.inc");'),
  [`${W}/src/evil.inc`]: evilFn,
}), [`${W}/src/lib.rs:3: suppress.unsafe`]);

failsWith("N12: a path in cfg_attr in the worker", () => earfulTree({
  [`${W}/src/lib.rs`]: workerLib('#[cfg_attr(all(), path = "../extra/evil.rs")]\npub mod evil;'),
  [`${W}/extra/evil.rs`]: evilFn,
}), [`${W}/src/lib.rs:3: suppress.unsafe`]);

failsWith("N12: a path in cfg_attr in the service, followed to the file it names", () => earfulTree({
  [`${S}/src/lib.rs`]: `//! S.\n${forbid}#[cfg_attr(all(), path = "../extra/m.rs")]\nmod m;\n`,
  [`${S}/extra/m.rs`]: MAC,
}), [`${S}/extra/m.rs:5: suppress.unsafe`]);

test("unsafe: passes on a path in cfg_attr outside the worker that names a clean file", () => {
  const root = earfulTree({
    [`${S}/src/lib.rs`]: `//! S.\n${forbid}#[cfg_attr(test, path = "../tests/common/hang.rs")]\nmod hang;\n`,
    [`${S}/tests/common/hang.rs`]: "//! Hang.\npub fn h() {}\n",
  });
  assert.deepEqual(unsafeFound(root), []);
});
