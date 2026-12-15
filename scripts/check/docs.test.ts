import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDocs } from "./docs.ts";
import { generateCodeowners, beginMarker, endMarker } from "../codeowners.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree, writeTree } from "../lib/fixture.ts";

const pointers = "- [README.md](README.md)\n- [CONTRIBUTING.md](CONTRIBUTING.md)\n";
const agents = `${pointers}- [ADRs](docs/adrs/)\n- [OpenSpec](openspec/)\n`;
const moduleAgents = `${pointers}- [ADRs](../../docs/adrs/)\n- [OpenSpec](../../openspec/)\n`;

/** A tree that passes: root and one module with all their documents and an up-to-date CODEOWNERS. */
function goodTree(): string {
  const root = makeTree({
    "README.md": "# Repo\n\nSee [the module](modules/example/README.md).\n",
    "CONTRIBUTING.md": "# Contributing\n",
    "AGENTS.md": agents,
    "CLAUDE.md": "@AGENTS.md\n",
    "modules/example/README.md": "# Example\n\nBack to [the root](../../README.md).\n",
    "modules/example/CONTRIBUTING.md": "# Contributing\n",
    "modules/example/AGENTS.md": moduleAgents,
    "docs/adrs/0000-x.md": "",
    "openspec/config.yaml": "",
    "modules/example/CLAUDE.md": "@AGENTS.md\n",
    "modules/example/CODEOWNERS": "* @owner\n",
  });
  const base = `* @owner\n${beginMarker}\n${endMarker}\n`;
  writeTree(root, { ".github/CODEOWNERS": generateCodeowners(root, base) });
  return root;
}

const rules = (root: string) => checkDocs(root).map((p) => `${p.file}: ${p.rule}`);

test("passes on a complete tree", () => {
  assert.deepEqual(checkDocs(goodTree()), []);
});

test("names a missing module document", () => {
  const root = goodTree();
  writeTree(root, { "modules/example/AGENTS.md": null });
  assert.deepEqual(rules(root), ["modules/example/AGENTS.md: docs.missing-file"]);
});

test("names a missing root document", () => {
  const root = goodTree();
  writeTree(root, { "CONTRIBUTING.md": null });
  assert.deepEqual(rules(root), ["CONTRIBUTING.md: docs.missing-file", "AGENTS.md: docs.broken-link"]);
});

test("a new module folder needs its documents with no other change", () => {
  const root = goodTree();
  writeTree(root, { "modules/new/src/x.rs": "" });
  const found = rules(root);
  for (const f of ["README.md", "CONTRIBUTING.md", "AGENTS.md", "CLAUDE.md", "CODEOWNERS"]) {
    assert.ok(found.includes(`modules/new/${f}: docs.missing-file`), f);
  }
});

test("fails when CLAUDE.md holds more than the pointer", () => {
  const root = goodTree();
  writeTree(root, { "modules/example/CLAUDE.md": "@AGENTS.md\n\nAlso do this.\n" });
  assert.deepEqual(rules(root), ["modules/example/CLAUDE.md: docs.claude-pointer"]);
});

test("fails when AGENTS.md does not point to README and CONTRIBUTING", () => {
  const root = goodTree();
  writeTree(root, { "AGENTS.md": "- [README.md](README.md)\n" });
  assert.deepEqual(rules(root), ["AGENTS.md: docs.agents-pointers"]);
});

test("fails when a module AGENTS.md does not point to the ADRs and OpenSpec", () => {
  const root = goodTree();
  writeTree(root, { "modules/example/AGENTS.md": pointers });
  const problems = checkDocs(root);
  assert.deepEqual(problems.map((p) => `${p.file}: ${p.rule}`), ["modules/example/AGENTS.md: docs.agents-pointers"]);
  assert.match(problems[0].message, /docs\/adrs\/ and openspec\//);
});

test("AGENTS.md pointers may be written as ./ links", () => {
  const root = goodTree();
  writeTree(root, { "AGENTS.md": "- [r](./README.md)\n- [c](./CONTRIBUTING.md)\n- [a](./docs/adrs)\n- [o](openspec/config.yaml)\n" });
  assert.deepEqual(checkDocs(root), []);
});

test("a CRLF .github/CODEOWNERS gets one clear line-ending error", () => {
  const root = goodTree();
  const text = readFileSync(join(root, ".github/CODEOWNERS"), "utf8");
  writeTree(root, { ".github/CODEOWNERS": text.replace(/\n/g, "\r\n") });
  const problems = checkDocs(root);
  assert.deepEqual(problems.map((p) => p.rule), ["docs.line-endings"]);
});

test("fails on a stale .github/CODEOWNERS and says to run the generator", () => {
  const root = goodTree();
  writeTree(root, { "modules/example/CODEOWNERS": "* @owner\n/schema/ @owner\n" });
  const problems = checkDocs(root);
  assert.deepEqual(problems.map((p) => `${p.file}: ${p.rule}`), [".github/CODEOWNERS: docs.codeowners-stale"]);
  assert.match(problems[0].message, /just codeowners-gen/);
});

test("fails on a missing .github/CODEOWNERS", () => {
  const root = goodTree();
  writeTree(root, { ".github/CODEOWNERS": null });
  assert.deepEqual(rules(root), [".github/CODEOWNERS: docs.missing-file"]);
});

test("names a broken link with its line", () => {
  const root = goodTree();
  writeTree(root, { "modules/example/README.md": "# Example\n\nSee [gone](docs/gone.md).\n" });
  const problems = checkDocs(root);
  assert.deepEqual(problems.map((p) => `${p.file}:${p.line}: ${p.rule}`), [
    "modules/example/README.md:3: docs.broken-link",
  ]);
});
