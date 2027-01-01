import { test } from "node:test";
import assert from "node:assert/strict";
import { globMatches, headingSlug, listModules, markdownLinks, brokenLinks, walkFiles } from "./repo.ts";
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

test("what git leaves of a removed module, its build output, is not a module", () => {
  const root = makeTree({ "modules/a/README.md": "", "modules/gone/target/debug/x": "" });
  assert.deepEqual(listModules(root), ["a"]);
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
  const root = makeTree({ "docs/a.md": "[ok](b.md) [web](https://x.y) [anchor](#top) [bad](missing.md)\n\n# Top\n", "docs/b.md": "" });
  assert.deepEqual(brokenLinks(root, "docs/a.md"), [{ target: "missing.md", line: 1, reason: "does not resolve" }]);
});

test("markdownLinks also finds reference definitions", () => {
  assert.deepEqual(markdownLinks("See [x][ref].\n\n[ref]: nope.md\n"), [{ target: "nope.md", line: 3 }]);
});

test("brokenLinks accepts ./ links and checks heading anchors with GitHub slugs", () => {
  const root = makeTree({
    "a.md": "[r](./b.md) [h](b.md#the-ok-heading-2) [c](b.md#code-and-text) [bad](b.md#nope) [self](#top-part)\n\n# Top part\n",
    "b.md": "# The OK heading!\n\n## The OK heading\n\n## `code` and text\n\n```\n# not a heading\n```\n\n## The OK heading\n",
  });
  assert.deepEqual(brokenLinks(root, "a.md").map((l) => l.target), ["b.md#nope"]);
});

test("slugify headings like GitHub", () => {
  assert.equal(headingSlug("Options considered"), "options-considered");
  assert.equal(headingSlug("`just` & the 1a PR: done!"), "just--the-1a-pr-done");
});
