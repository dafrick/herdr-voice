import { test } from "node:test";
import assert from "node:assert/strict";
import { globMatches, listModules, markdownLinks, brokenLinks, walkFiles } from "./repo.ts";
import { makeTree } from "./fixture.ts";

test("globMatches handles **, * and literal paths", () => {
  assert.ok(globMatches("**", "a/b/c.rs"));
  assert.ok(globMatches("modules/earful/**", "modules/earful/crates/earful/src/sink.rs"));
  assert.ok(!globMatches("modules/earful/**", "modules/herdr-voice/mod/main.js"));
  assert.ok(globMatches("modules/*/justfile", "modules/earful/justfile"));
  assert.ok(!globMatches("modules/*/justfile", "modules/earful/x/justfile"));
  assert.ok(globMatches("docs/**/*.md", "docs/adrs/0000-x.md"));
  assert.ok(globMatches("docs/**/*.md", "docs/architecture.md"));
  assert.ok(globMatches("README.md", "README.md"));
  assert.ok(!globMatches("README.md", "modules/earful/README.md"));
});

test("listModules returns every folder directly in modules/", () => {
  const root = makeTree({ "modules/b/x": "", "modules/a/y": "", "modules/file.txt": "" });
  assert.deepEqual(listModules(root), ["a", "b"]);
});

test("walkFiles skips .git, target and node_modules", () => {
  const root = makeTree({ "a.txt": "", ".git/HEAD": "", "m/target/x": "", "m/node_modules/y": "", "m/src/z": "" });
  assert.deepEqual(walkFiles(root), ["a.txt", "m/src/z"]);
});

test("markdownLinks finds inline links with line numbers, outside code", () => {
  const text = "see [a](a.md) and [b](https://x.y)\n```\n[c](c.md)\n```\n`[d](d.md)` [e](e.md#part)\n";
  assert.deepEqual(markdownLinks(text), [
    { target: "a.md", line: 1 },
    { target: "https://x.y", line: 1 },
    { target: "e.md#part", line: 5 },
  ]);
});

test("brokenLinks reports relative links to missing files only", () => {
  const root = makeTree({ "docs/a.md": "[ok](b.md) [web](https://x.y) [anchor](#top) [bad](missing.md)\n", "docs/b.md": "" });
  assert.deepEqual(brokenLinks(root, "docs/a.md"), [{ target: "missing.md", line: 1 }]);
});
