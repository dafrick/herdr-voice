import { test } from "node:test";
import assert from "node:assert/strict";
import { changeLines, issueBody, lockChanges } from "./flake-update.ts";

const node = (rev: string, lastModified: number) => ({
  locked: { owner: "NixOS", repo: "nixpkgs", rev, lastModified, type: "github" },
});

const before = {
  nodes: { root: {}, nixpkgs: node("a".repeat(40), 1797243615), "rust-overlay": node("c".repeat(40), 1797370063) },
};

test("finds no change between equal locks", () => {
  assert.deepEqual(lockChanges(before, structuredClone(before)), []);
});

test("lists each input with a new revision, with dates and a compare link", () => {
  const after = structuredClone(before);
  after.nodes.nixpkgs = node("b".repeat(40), 1797843615);
  const changes = lockChanges(before, after);
  assert.deepEqual(changeLines(changes), ["nixpkgs: aaaaaaaaaaaa (2026-12-14) -> bbbbbbbbbbbb (2026-12-21)"]);
  assert.match(issueBody(changes), /https:\/\/github\.com\/NixOS\/nixpkgs\/compare\/a{40}\.\.\.b{40}/);
});

test("reports an input that was added or removed", () => {
  const after = structuredClone(before) as { nodes: Record<string, unknown> };
  delete after.nodes["rust-overlay"];
  after.nodes.other = node("d".repeat(40), 1797843615);
  assert.deepEqual(lockChanges(before, after as typeof before).map((c) => c.input), ["other", "rust-overlay"]);
});
