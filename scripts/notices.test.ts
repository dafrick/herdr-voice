// The third-party notices of Earful's release (add-repo-foundation task 4.5): assembling them, reading the sources
// they come from, and the drift check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkNotices, headerComment, lineWith, noticesPath, renderNotices, zigLibDir } from "./notices.ts";
import type { NoticeInputs } from "./notices.ts";
import { makeTree } from "./lib/fixture.ts";

const inputs: NoticeInputs = {
  crates: "--------\nMIT License (MIT)\n\nUsed by:\n  - demo-dep 1.0.0\n\nPermission is hereby granted\n",
  whisper: { version: "0.15.0", license: "MIT License\n\nCopyright (c) 2023-2024 The ggml authors\n" },
  yarn: "// MIT licensed. Copyright (c) 2023 Jeffrey Quesnelle and Bowen Peng.",
  vulkan: "Copyright 2015-2026 The Khronos Group Inc.\nSPDX-License-Identifier: Apache-2.0 OR MIT",
  llvm: [
    { name: "libc++", text: "libc++ licence\n" },
    { name: "libc++abi", text: "libc++abi licence\n" },
    { name: "libunwind", text: "libunwind licence\n" },
  ],
  rustVersion: "1.100.1",
};

test("the notices hold every component, the crates last, and nothing from this machine", () => {
  const text = renderNotices(inputs);
  for (const want of [
    "Earful is licensed under the Apache License 2.0",
    "whisper.cpp and ggml (vendored in whisper-rs-sys 0.15.0)",
    "The ggml authors",
    "Jeffrey Quesnelle and Bowen Peng",
    "The Khronos Group Inc.",
    "libc++abi licence",
    "libunwind licence",
    "Copyright (c) Zig contributors",
    "The Rust standard library (Rust 1.100.1)",
    "Silero VAD",
    "demo-dep 1.0.0",
  ]) assert.ok(text.includes(want), `missing ${want}`);
  assert.ok(text.indexOf("demo-dep") > text.indexOf("Rust standard library"));
  assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"));
  assert.doesNotMatch(text, /\/nix\/store|\/home\//);
  assert.equal(renderNotices(inputs), text);
  assert.doesNotMatch(renderNotices({ ...inputs, crates: "a\r\nb  \r\n" }), /\r| $/m, "LF only, no trailing blanks");
});

test("reads zig's lib folder from `zig env` in either output format", () => {
  assert.equal(zigLibDir('.{\n    .zig_exe = "/z/bin/zig",\n    .lib_dir = "/z/lib/zig",\n}\n'), "/z/lib/zig");
  assert.equal(zigLibDir('{"zig_exe": "/z/bin/zig", "lib_dir": "/z/lib"}'), "/z/lib");
  assert.equal(zigLibDir("nothing"), undefined);
});

test("takes a header comment and a marked line from a source file, and fails when the marker is gone", () => {
  const hpp = "// Copyright 2015-2026 The Khronos Group Inc.\n// SPDX-License-Identifier: Apache-2.0 OR MIT\n//\n\n// generated\n#ifndef X\n";
  assert.equal(headerComment(hpp), "Copyright 2015-2026 The Khronos Group Inc.\nSPDX-License-Identifier: Apache-2.0 OR MIT");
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

  assert.deepEqual(checkNotices(makeTree({}), gen).map((p) => p.rule), ["notices.missing"]);
});

test("a source that cannot be read is a problem, not a stale file", () => {
  const root = makeTree({ [noticesPath]: "x\n" });
  const problems = checkNotices(root, () => ({ problems: [{ file: "modules/earful/Cargo.toml", rule: "notices.tool", message: "cargo-about not found" }] }));
  assert.deepEqual(problems.map((p) => p.rule), ["notices.tool"]);
});
