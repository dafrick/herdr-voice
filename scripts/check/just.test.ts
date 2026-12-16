import { test } from "node:test";
import assert from "node:assert/strict";
import { checkJustfile, isNounVerb } from "./just.ts";
import { makeTree, writeTree } from "../lib/fixture.ts";

const good = `import 'modules/earful/justfile'

check_steps := "test fmt-check"

# List every recipe (the default)
[group('help')]
help:
    @just --list

# Run every test
[group('dev')]
test:
    true

# Run every check
[group('check')]
check:
    true

# Check formatting
[group('check')]
fmt-check:
    true
`;

const moduleJustfile = "# Build Earful\n[group('dev')]\nearful-build:\n    true\n";

function goodTree(): string {
  return makeTree({ justfile: good, "modules/earful/justfile": moduleJustfile });
}

const found = (root: string) => checkJustfile(root).map((p) => `${p.file}: ${p.rule}: ${p.message}`);

test("names are noun then verb, with the standard short names allowed", () => {
  for (const name of ["adr-new", "schema-check", "release-dry-run", "codeowners-gen", "help", "check", "test", "fmt"]) {
    assert.equal(isNounVerb(name), true, name);
  }
  for (const name of ["build", "check-schema", "new-adr", "Adr-new", "adr_new", "adr-frobnicate", "lint"]) {
    assert.equal(isNounVerb(name), false, name);
  }
});

test("passes on documented, grouped, noun-verb recipes", () => {
  assert.deepEqual(found(goodTree()), []);
});

test("fails on a recipe without a doc comment and names it", () => {
  const root = goodTree();
  writeTree(root, { "modules/earful/justfile": `${moduleJustfile}\n[group('dev')]\nearful-run:\n    true\n` });
  assert.deepEqual(found(root), ["modules/earful/justfile: just.doc: recipe earful-run has no doc comment (a # line above it)"]);
});

test("fails on a name that is not noun-verb", () => {
  const root = goodTree();
  writeTree(root, { justfile: `${good}\n# Build everything\n[group('dev')]\nbuild-all:\n    true\n` });
  assert.deepEqual(found(root).map((l) => l.split(": ").slice(0, 2).join(": ")), ["justfile: just.name"]);
});

test("fails on a recipe without a group", () => {
  const root = goodTree();
  writeTree(root, { justfile: `${good}\n# Run Earful\nearful-run:\n    true\n` });
  assert.deepEqual(found(root), ["justfile: just.group: recipe earful-run has no [group(...)]"]);
});

test("fails on a check that is not in the check group or not run by just check", () => {
  const root = goodTree();
  writeTree(root, { justfile: `${good}\n# Check docs\n[group('dev')]\ndocs-check:\n    true\n` });
  assert.deepEqual(found(root), [
    "justfile: just.check-group: recipe docs-check ends in -check but is not in the check group",
    "justfile: just.check-step: recipe docs-check is not in check_steps, so just check does not run it",
  ]);
});

test("a check listed in notYetInCheck may stay out of check_steps, but not be in both", () => {
  const root = goodTree();
  const journey = "\n# Run the journeys\n[group('check')]\njourney-check:\n    true\n";
  writeTree(root, { justfile: `${good}${journey}` });
  assert.deepEqual(found(root), []);
  writeTree(root, { justfile: `${good.replace('"test fmt-check"', '"test fmt-check journey-check"')}${journey}` });
  assert.deepEqual(found(root), [
    "justfile: just.check-step: recipe journey-check is in check_steps; remove it from notYetInCheck in scripts/check/just.ts",
  ]);
});

test("fails on a check step that is not a recipe", () => {
  const root = goodTree();
  writeTree(root, { justfile: good.replace('"test fmt-check"', '"test fmt-check lint-check"') });
  assert.deepEqual(found(root), ["justfile: just.check-step: check_steps names lint-check, which is not a recipe"]);
});

test("reports a justfile just cannot read", () => {
  const root = makeTree({ justfile: "oops: (\n" });
  assert.deepEqual(checkJustfile(root).map((p) => p.rule), ["just.parse"]);
});
