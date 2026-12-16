import { test } from "node:test";
import assert from "node:assert/strict";
import { checkArchive } from "./spec.ts";
import { makeTree } from "../lib/fixture.ts";

const done = "# Tasks\n\n## 1. Build\n\n- [x] 1.1 One\n- [X] 1.2 Two\n";
const partly = "# Tasks\n\n- [x] 1.1 One\n- [ ] 1.2 Two\n";

test("fails on an open change whose tasks are all ticked, naming the change and the command", () => {
  const root = makeTree({ "openspec/changes/add-thing/tasks.md": done });
  const problems = checkArchive(root);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].file, "openspec/changes/add-thing/tasks.md");
  assert.equal(problems[0].rule, "spec.archive");
  assert.match(problems[0].message, /add-thing/);
  assert.match(problems[0].message, /openspec archive add-thing/);
  assert.match(problems[0].message, /own pull request/);
});

test("passes when a task is still open", () => {
  assert.deepEqual(checkArchive(makeTree({ "openspec/changes/add-thing/tasks.md": partly })), []);
});

test("passes on a change without tasks.md or with no tasks", () => {
  const root = makeTree({
    "openspec/changes/a/proposal.md": "# A\n",
    "openspec/changes/b/tasks.md": "# Tasks\n\nNothing yet.\n",
  });
  assert.deepEqual(checkArchive(root), []);
});

test("ignores archived changes and a missing openspec folder", () => {
  const root = makeTree({ "openspec/changes/archive/2026-01-01-old/tasks.md": done });
  assert.deepEqual(checkArchive(root), []);
  assert.deepEqual(checkArchive(makeTree({ "README.md": "x\n" })), []);
});

test("reports each fully ticked change", () => {
  const root = makeTree({
    "openspec/changes/a/tasks.md": done,
    "openspec/changes/b/tasks.md": partly,
    "openspec/changes/c/tasks.md": done,
  });
  assert.deepEqual(checkArchive(root).map((p) => p.file), [
    "openspec/changes/a/tasks.md",
    "openspec/changes/c/tasks.md",
  ]);
});

test("counts indented subtasks and an upper-case [X]", () => {
  const nested = "# Tasks\n\n- [x] 1 Parent\n  - [X] 1.1 Child\n  - [ ] 1.2 Open child\n";
  assert.deepEqual(checkArchive(makeTree({ "openspec/changes/a/tasks.md": nested })), []);
  const allNested = "# Tasks\n\n- [X] 1 Parent\n    - [x] 1.1 Child\n";
  assert.equal(checkArchive(makeTree({ "openspec/changes/a/tasks.md": allNested })).length, 1);
});

test("ignores checkboxes inside fenced code blocks", () => {
  const fenced = "# Tasks\n\nWrite them like this:\n\n```md\n- [ ] 1.1 Example\n```\n\n- [x] 1.1 Real\n";
  assert.equal(checkArchive(makeTree({ "openspec/changes/a/tasks.md": fenced })).length, 1);
  const onlyExample = "# Tasks\n\n~~~\n- [x] Example\n~~~\n";
  assert.deepEqual(checkArchive(makeTree({ "openspec/changes/a/tasks.md": onlyExample })), []);
});
