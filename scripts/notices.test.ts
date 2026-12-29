// The third-party notices of Earful's release (add-repo-foundation task 4.5): assembling them, reading the sources
// they come from, and the drift check.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  acceptedProblems, blockComment, checkNotices, crateLicenses, mergeAbout, headerComment, inTreeNotices, licenceList, lineWith, noticesPath, placeholderProblems,
  aboutWarnings, engineNotices, renderNotices, stdCrateNotices, zigLibDir,
} from "./notices.ts";
import type { AboutJson, NoticeInputs } from "./notices.ts";
import { makeTree } from "./lib/fixture.ts";

const inputs: NoticeInputs = {
  crates: [{ name: "MIT License", id: "MIT", text: "MIT License\n\nCopyright (c) 2020 Demo\n\nPermission is hereby granted\n", crates: ["demo-dep"] }],
  engine: [
    { file: "transcribe.cpp: LICENSE", text: "MIT License\n\nCopyright (c) 2026 The transcribe.cpp authors\n" },
    { file: "ggml: ggml/LICENSE", text: "MIT License\n\nCopyright (c) 2023-2026 The ggml authors\n" },
    { file: "miniz: src/third_party/miniz/LICENSE", text: "Copyright 2013-2014 RAD Game Tools and Valve Software\n" },
    { file: "Silero VAD (the segmentation code): src/third_party/silero_vad/LICENSE", text: "Copyright (c) 2020-present Silero Team\n" },
  ],
  yarn: "// MIT licensed. Copyright (c) 2023 Jeffrey Quesnelle and Bowen Peng.",
  vulkan: "Copyright 2015-2026 The Khronos Group Inc.\nSPDX-License-Identifier: Apache-2.0 OR MIT",
  awsLc: [
    { file: "aws-lc-sys: LICENSE", text: "Copyright (c) 1995-1998 Eric Young (eay@cryptsoft.com). All rights reserved.\n" },
    { file: "aws-lc-sys: third_party/jitterentropy (jitterentropy.h)", text: "Copyright Stephan Mueller <smueller@chronox.de>, 2014 - 2025\n" },
  ],
  llvm: [
    { name: "libc++", text: "libc++ licence\n" },
    { name: "libc++abi", text: "libc++abi licence\n" },
    { name: "libunwind", text: "libunwind licence\n" },
  ],
  rustStd: {
    inTree: [{ path: "library/core/src/unicode", license: "Unicode-3.0", copyright: ["1991-2024 Unicode, Inc"] }],
    crates: [{ name: "hashbrown", texts: ["Copyright (c) 2016 Amanieu d'Antras\n\nPermission is hereby granted\n"] }],
    licenses: [{ id: "Unicode-3.0", text: "UNICODE LICENSE V3\n" }],
  },
};

test("the notices hold every component, the crates last, and nothing from this machine", () => {
  const text = renderNotices(inputs);
  for (const want of [
    "Earful is licensed under the Apache License 2.0",
    "transcribe.cpp, ggml, miniz and Silero VAD (vendored in transcribe-cpp-sys)",
    "The transcribe.cpp authors",
    "The ggml authors",
    "RAD Game Tools",
    "Silero Team",
    "Jeffrey Quesnelle and Bowen Peng",
    "The Khronos Group Inc.",
    "AWS-LC",
    "Eric Young",
    "Stephan Mueller",
    "libc++abi licence",
    "libunwind licence",
    "Copyright (c) Zig contributors",
    "The Rust standard library",
    "1991-2024 Unicode, Inc",
    "UNICODE LICENSE V3",
    "Amanieu d'Antras",
    "Silero VAD",
    "  - demo-dep (https://crates.io/crates/demo-dep)",
  ]) assert.ok(text.includes(want), `missing ${want}`);
  assert.ok(text.indexOf("demo-dep") > text.indexOf("Amanieu"));
  assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"));
  assert.doesNotMatch(text, /\/nix\/store|\/home\//);
  assert.equal(renderNotices(inputs), text);
  assert.doesNotMatch(renderNotices({ ...inputs, engine: [{ file: "x", text: "a\r\nb  \r\n" }] }), /\r| $/m, "LF only, no trailing blanks");
});

const about: AboutJson = {
  licenses: [
    { name: "MIT License", id: "MIT", text: "MIT text", source_path: "LICENSE-MIT", used_by: [{ crate: { name: "b", version: "1.2.0" } }, { crate: { name: "a", version: "0.1.0" } }, { crate: { name: "a", version: "0.2.0" } }] },
    { name: "ISC License", id: "ISC", text: "ISC template", source_path: null, used_by: [{ crate: { name: "aws-lc-sys", version: "0.48.0" } }] },
    { name: "Apache License 2.0", id: "Apache-2.0", text: "Apache text", source_path: null, used_by: [{ crate: { name: "aws-lc-rs", version: "1.0.0" } }, { crate: { name: "b", version: "1.2.0" } }] },
  ],
};

test("crates are listed by name only, sorted and once, without the ones written out by hand", () => {
  const list = crateLicenses(about, ["aws-lc-sys", "aws-lc-rs"]);
  assert.deepEqual(list.map((l) => [l.id, l.crates]), [["Apache-2.0", ["b"]], ["MIT", ["a", "b"]]]);
  // A version bump changes nothing; a new licence text does.
  const bumped = structuredClone(about);
  bumped.licenses[0].used_by[0].crate.version = "1.3.0";
  assert.deepEqual(crateLicenses(bumped, ["aws-lc-sys", "aws-lc-rs"]), list);
  bumped.licenses[0].text = "MIT text, new copyright";
  assert.notDeepEqual(crateLicenses(bumped, ["aws-lc-sys", "aws-lc-rs"]), list);
});

test("the service's and the worker's crates are listed together, each text once (isolate-speech-engine task 4.4)", () => {
  // The service no longer links the engine, so cargo-about runs on each package a release ships.
  const text = (t: string, ...crates: string[]) => ({ name: "MIT License", id: "MIT", text: t, used_by: crates.map((name) => ({ crate: { name, version: "1.0.0" } })) });
  const service: AboutJson = { licenses: [text("by a", "a", "shared"), text("by s", "s")] };
  const worker: AboutJson = { licenses: [text("by a", "shared", "transcribe-cpp"), text("by w", "w")] };
  const list = crateLicenses(mergeAbout(service, worker), []);
  assert.deepEqual(list.map((l) => `${l.text}: ${l.crates.join(",")}`), ["by a: a,shared,transcribe-cpp", "by s: s", "by w: w"]);
});

test("texts of one licence are in the same order whatever order cargo-about gives them in", () => {
  // cargo-about orders texts of one licence used by as many crates differently on x86_64 and aarch64. Ours: by
  // licence, then the most crates first, then by the crates' names.
  const text = (t: string, ...crates: string[]) => ({ name: "MIT License", id: "MIT", text: t, used_by: crates.map((name) => ({ crate: { name, version: "1.0.0" } })) });
  const isc = { name: "ISC License", id: "ISC", text: "ISC", used_by: [{ crate: { name: "i", version: "1.0.0" } }] };
  const one: AboutJson = { licenses: [text("by z", "z"), text("by c and d", "d", "c"), text("by m", "m"), isc] };
  const other: AboutJson = { licenses: [text("by m", "m"), text("by z", "z"), text("by c and d", "c", "d"), isc] };
  const order = (a: AboutJson) => crateLicenses(a, []).map((l) => `${l.id} ${l.crates.join(",")}`);
  assert.deepEqual(order(one), ["ISC i", "MIT c,d", "MIT m", "MIT z"]);
  assert.deepEqual(order(other), order(one));
});

test("template placeholders fail, the Apache licence's own appendix does not", () => {
  const text = "Copyright [yyyy] [name of copyright owner]\nok\nCopyright (c) <year> <owner>.\nCopyright (c) 2004-2010 by Internet Systems Consortium, Inc. (\"ISC\")\nCopyright (c) <year> <copyright holders>\n";
  const problems = placeholderProblems(text);
  assert.deepEqual(problems.map((p) => [p.rule, p.line]), [["notices.placeholder", 3], ["notices.placeholder", 4], ["notices.placeholder", 5]]);
  assert.deepEqual(placeholderProblems(renderNotices(inputs)), []);
});

test("about.toml accepts exactly deny.toml's licences", () => {
  const deny = '[licenses]\n# why\nallow = [\n  "MIT",\n  # file-level\n  "MPL-2.0",\n]\nconfidence-threshold = 0.93\n';
  assert.deepEqual(licenceList(deny, "allow"), ["MIT", "MPL-2.0"]);
  assert.deepEqual(acceptedProblems('accepted = ["MPL-2.0", "MIT"]\n', deny), []);
  const p = acceptedProblems('accepted = ["MIT", "GPL-3.0"]\n', deny);
  assert.deepEqual(p.map((x) => x.rule), ["notices.accepted"]);
  assert.match(p[0].message, /GPL-3\.0.*MPL-2\.0/);
});

test("reads the Rust standard library's in-tree notices and picks each crate's MIT text", () => {
  const html = `<div style="x"><p><b>File/Directory:</b> <code>library/core/src/unicode</code></p>
    <p><b>License:</b> Unicode-3.0</p>
    <p><b>Copyright:</b> 1991-2024 Unicode, Inc</p>
    <p><b>Exceptions:</b></p></div><h2 id="out-of-tree-dependencies">`;
  assert.deepEqual(inTreeNotices(html), [{ path: "library/core/src/unicode", license: "Unicode-3.0", copyright: ["1991-2024 Unicode, Inc"] }]);
  const files = new Map([
    ["gimli", { names: ["Cargo.toml", "LICENSE-APACHE", "LICENSE-MIT"], read: (f: string) => `${f} of gimli` }],
    ["miniz_oxide", { names: ["LICENSE", "LICENSE-APACHE.md", "LICENSE-MIT.md", "LICENSE-ZLIB.md"], read: (f: string) => `${f} of miniz` }],
    ["object", { names: ["LICENSE-APACHE"], read: () => "" }],
  ]);
  assert.deepEqual(stdCrateNotices(files, ["miniz_oxide", "gimli"]), [{ name: "gimli", texts: ["LICENSE-MIT of gimli"] }, { name: "miniz_oxide", texts: ["LICENSE-MIT.md of miniz"] }]);
  assert.throws(() => stdCrateNotices(files, ["object"]), /object/);
  assert.throws(() => stdCrateNotices(files, ["addr2line"]), /addr2line/);
});

test("reads zig's lib folder from `zig env` in either output format", () => {
  assert.equal(zigLibDir('.{\n    .zig_exe = "/z/bin/zig",\n    .lib_dir = "/z/lib/zig",\n}\n'), "/z/lib/zig");
  assert.equal(zigLibDir('{"zig_exe": "/z/bin/zig", "lib_dir": "/z/lib"}'), "/z/lib");
  assert.equal(zigLibDir("nothing"), undefined);
});

test("takes a header comment and a marked line from a source file, and fails when the marker is gone", () => {
  const hpp = "// Copyright 2015-2026 The Khronos Group Inc.\n// SPDX-License-Identifier: Apache-2.0 OR MIT\n//\n\n// generated\n#ifndef X\n";
  assert.equal(headerComment(hpp), "Copyright 2015-2026 The Khronos Group Inc.\nSPDX-License-Identifier: Apache-2.0 OR MIT");
  assert.equal(blockComment("/*\n * Copyright X\n *\n * License\n */\n#ifndef Y\n"), "Copyright X\n\nLicense");
  assert.equal(lineWith("a\n  // MIT licensed. Copyright (c) X.\nb\n", /MIT licensed/, "ops.cpp"), "// MIT licensed. Copyright (c) X.");
  assert.throws(() => lineWith("a\nb\n", /MIT licensed/, "ops.cpp"), /ops\.cpp.*MIT licensed/);
});

test("the check passes when the file matches, and names the recipe when it is stale or missing", () => {
  const text = renderNotices(inputs);
  const root = makeTree({ [noticesPath]: text });
  const gen = () => ({ text, problems: [] });
  assert.deepEqual(checkNotices(root, gen), []);

  const stale = makeTree({ [noticesPath]: text.replace("demo-dep", "old-dep") });
  const problems = checkNotices(stale, gen);
  assert.deepEqual(problems.map((p) => p.rule), ["notices.stale"]);
  assert.match(problems[0].message, /just notices-gen/);
  assert.equal(problems[0].file, noticesPath);
  assert.ok(problems[0].line && problems[0].line > 1, "names the first line that differs");
  // CI shows what differs: the committed lines (-) and the generated ones (+), from the first difference to the last.
  const changed = text.split("\n").find((l) => l.includes("demo-dep"))!;
  assert.match(problems[0].message, new RegExp(`\n- ${changed.replace("demo-dep", "old-dep").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n`));
  assert.match(problems[0].message, new RegExp(`\n\\+ ${changed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\n|$)`));
  const long = makeTree({ [noticesPath]: text + "x\n".repeat(500) });
  assert.ok(checkNotices(long, gen)[0].message.split("\n").length < 60, "a long difference is cut short");

  assert.deepEqual(checkNotices(makeTree({}), gen).map((p) => p.rule), ["notices.missing"]);
});

test("generated text with a placeholder fails even when the file matches it", () => {
  const text = `${renderNotices(inputs)}Copyright (c) <year> <owner>.\n`;
  const root = makeTree({ [noticesPath]: text });
  assert.deepEqual(checkNotices(root, () => ({ text, problems: [] })).map((p) => p.rule), ["notices.placeholder"]);
});

test("a source that cannot be read is a problem, not a stale file", () => {
  const root = makeTree({ [noticesPath]: "x\n" });
  const problems = checkNotices(root, () => ({ problems: [{ file: "modules/earful/Cargo.toml", rule: "notices.tool", message: "cargo-about not found" }] }));
  assert.deepEqual(problems.map((p) => p.rule), ["notices.tool"]);
});

/** A transcribe-cpp-sys source tree with the licence files 0.6.0 ships. */
const engineCrate = (extra: Record<string, string> = {}) => {
  const top = "MIT License\n\nCopyright (c) 2026 The transcribe.cpp authors\n";
  const ggml = "MIT License\n\nCopyright (c) 2023-2026 The ggml authors\n";
  const miniz = "Copyright 2013-2014 RAD Game Tools and Valve Software\n";
  const silero = "MIT License\n\nCopyright (c) 2020-present Silero Team\n";
  return makeTree({
    "LICENSE": top,
    "bindings/rust/sys/LICENSE": top,
    "ggml/LICENSE": ggml,
    "src/third_party/miniz/LICENSE": miniz,
    "src/third_party/silero_vad/LICENSE": silero,
    "THIRD-PARTY-LICENSES.md": `# Third-party licenses\n\n## ggml\n\n\`\`\`\n${ggml}\`\`\`\n\n## miniz\n\n\`\`\`\n${miniz}\`\`\`\n\n## Silero VAD\n\n\`\`\`\n${silero}\`\`\`\n`,
    ...extra,
  });
};

test("every licence that ships inside transcribe-cpp-sys is in the notices, and a new one stops the generation", () => {
  const engine = engineNotices(engineCrate());
  const text = renderNotices({ ...inputs, engine });
  for (const holder of ["The transcribe.cpp authors", "The ggml authors", "RAD Game Tools and Valve Software", "Silero Team"]) {
    assert.match(text, new RegExp(holder), holder);
  }
  // THIRD-PARTY-LICENSES.md and the bindings' LICENSE are copies of these, so they add nothing; anything else is new.
  assert.throws(() => engineNotices(engineCrate({ "src/third_party/new/LICENSE": "New licence\n" })), /src\/third_party\/new\/LICENSE/);
  assert.throws(() => engineNotices(engineCrate({ "THIRD-PARTY-LICENSES.md": "## other\n\nOther text\n" })), /THIRD-PARTY-LICENSES\.md/);
  assert.throws(() => engineNotices(engineCrate({ "bindings/rust/sys/LICENSE": "different\n" })), /bindings\/rust\/sys\/LICENSE/);
});

test("a clarification cargo-about could not apply is a problem, not a warning that passes", () => {
  // cargo-about only warns, even with --fail, and then picks a licence file itself.
  const stderr = "2026-12-20T22:59:28Z [\x1b[33mWARN\x1b[0m] failed to validate all files specified in clarification for crate transcribe-cpp-sys 0.6.0: checksum mismatch, expected '00a5'\x1b[0m\n";
  const problems = aboutWarnings(stderr);
  assert.deepEqual(problems.map((p) => p.rule), ["notices.clarify"]);
  assert.match(problems[0].message, /transcribe-cpp-sys 0\.6\.0: checksum mismatch/);
  assert.doesNotMatch(problems[0].message, /\x1b/);
  assert.equal(aboutWarnings("2026-12-20T22:59:28Z [WARN] crate x has no license file\n").length, 1, "any warning fails closed");
  assert.deepEqual(aboutWarnings("Compiling things\n2026-12-20T22:59:28Z [INFO] gathered 400 crates\n"), []);
});
