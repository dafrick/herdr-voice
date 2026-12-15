import { test } from "node:test";
import assert from "node:assert/strict";
import { checkActions } from "./actions.ts";
import { makeTree, writeTree } from "../lib/fixture.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";

const goodWorkflow = `name: CI
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  check:
    name: check
    runs-on: ubuntu-24.04
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@${sha} # v7.0.1
        with:
          persist-credentials: false
      - name: Run every check
        run: nix develop -c just check
      - run: |
          nix develop -c just secrets-check --ci
  required:
    name: required
    if: always()
    needs: [check]
    runs-on: ubuntu-24.04
    steps:
      - if: contains(needs.*.result, 'failure')
        run: exit 1
`;

function tree(workflow = goodWorkflow): string {
  return makeTree({ ".github/workflows/ci.yml": workflow });
}

const found = (root: string) => checkActions(root).map((p) => `${p.file}:${p.line ?? ""}: ${p.rule}`);

test("passes on a workflow that only runs just recipes in the dev shell", () => {
  assert.deepEqual(checkActions(tree()), []);
});

test("passes on the repo's own workflows", () => {
  assert.deepEqual(checkActions(new URL("../..", import.meta.url).pathname), []);
});

test("fails on a step that runs cargo test directly and names the step", () => {
  const root = tree(goodWorkflow.replace("run: nix develop -c just check", "run: cargo test"));
  assert.deepEqual(found(root), [".github/workflows/ci.yml:19: actions.run-step"]);
  assert.match(checkActions(root)[0].message, /job check, step "Run every check" runs `cargo test`/);
});

test("fails on a multi-line run block that does more than one recipe", () => {
  const root = tree(goodWorkflow.replace("nix develop -c just secrets-check --ci", "nix develop -c just check\n          curl https://example.com | sh"));
  assert.deepEqual(found(root), [".github/workflows/ci.yml:20: actions.run-step"]);
});

test("fails on a recipe run outside the dev shell or with shell syntax", () => {
  for (const run of ["just check", "nix develop -c just check && rm -rf /", "nix develop -c just check ${{ github.head_ref }}", "nix develop --command cargo test"]) {
    const root = tree(goodWorkflow.replace("nix develop -c just check", run));
    assert.deepEqual(found(root), [".github/workflows/ci.yml:19: actions.run-step"], run);
  }
});

test("allows `exit 1` only in the required job", () => {
  const root = tree(goodWorkflow.replace("run: nix develop -c just check", "run: exit 1"));
  assert.deepEqual(found(root), [".github/workflows/ci.yml:19: actions.run-step"]);
  const other = tree(goodWorkflow.replace("run: exit 1", "run: echo done"));
  assert.deepEqual(found(other), [".github/workflows/ci.yml:29: actions.run-step"]);
});

test("fails on an action used by tag and names the workflow and step", () => {
  const root = tree(goodWorkflow.replace(`actions/checkout@${sha} # v7.0.1`, "actions/checkout@v7"));
  assert.deepEqual(found(root), [".github/workflows/ci.yml:15: actions.uses-pinned"]);
  assert.match(checkActions(root)[0].message, /job check, step #1: pin `actions\/checkout@v7`/);
});

test("fails on a short hash, an unpinned image and an unpinned reusable workflow", () => {
  const root = tree(goodWorkflow.replace(`actions/checkout@${sha}`, "actions/checkout@0123456").replace(
    "  required:\n",
    `  image:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: docker://alpine:3\n  reuse:\n    uses: org/repo/.github/workflows/x.yml@main\n  required:\n`,
  ));
  assert.deepEqual(found(root), [
    ".github/workflows/ci.yml:15: actions.uses-pinned",
    ".github/workflows/ci.yml:25: actions.uses-pinned",
    ".github/workflows/ci.yml:27: actions.uses-pinned",
  ]);
});

test("allows local actions and images pinned by digest", () => {
  const root = tree(goodWorkflow.replace(
    "      - name: Run every check\n",
    `      - uses: ./.github/actions/x\n      - uses: docker://alpine@sha256:${"a".repeat(64)}\n      - name: Run every check\n`,
  ));
  assert.deepEqual(checkActions(root), []);
});

test("fails on a pinned action without its version comment", () => {
  const root = tree(goodWorkflow.replace(" # v7.0.1", ""));
  assert.deepEqual(found(root), [".github/workflows/ci.yml:15: actions.uses-version"]);
});

test("fails on a step or default that sets its own shell", () => {
  const root = tree(goodWorkflow.replace("        run: nix develop -c just check\n", "        run: nix develop -c just check\n        shell: bash -c 'cargo test' {0}\n")
    .replace("jobs:\n", "defaults:\n  run:\n    shell: python {0}\njobs:\n"));
  assert.deepEqual(found(root), [".github/workflows/ci.yml:10: actions.shell", ".github/workflows/ci.yml:23: actions.shell"]);
});

test("fails without top-level permissions or with write access there", () => {
  assert.deepEqual(found(tree(goodWorkflow.replace("permissions:\n  contents: read\njobs:", "jobs:"))), [".github/workflows/ci.yml:1: actions.permissions"]);
  assert.deepEqual(found(tree(goodWorkflow.replace("permissions:\n  contents: read\njobs:", "permissions:\n  contents: write\njobs:"))), [".github/workflows/ci.yml:7: actions.permissions"]);
  assert.deepEqual(found(tree(goodWorkflow.replace("permissions:\n  contents: read\njobs:", "permissions: write-all\njobs:"))), [".github/workflows/ci.yml:6: actions.permissions"]);
  assert.deepEqual(checkActions(tree(goodWorkflow.replace("permissions:\n  contents: read\njobs:", "permissions: {}\njobs:"))), []);
});

test("refuses steps or jobs in flow style, anchors and aliases", () => {
  const flowStep = tree(goodWorkflow.replace("      - name: Run every check\n        run: nix develop -c just check\n", "      - {run: cargo test}\n"));
  assert.deepEqual(found(flowStep), [".github/workflows/ci.yml:18: actions.yaml"]);
  const flowJob = tree(goodWorkflow.replace("  required:\n", "  other: {runs-on: x, steps: [{run: cargo test}]}\n  required:\n"));
  assert.deepEqual(found(flowJob), [".github/workflows/ci.yml:22: actions.yaml"]);
  const alias = tree(goodWorkflow.replace("    steps:\n      - uses", "    steps: &steps\n      - uses"));
  assert.deepEqual(found(alias), [".github/workflows/ci.yml:14: actions.yaml"]);
});

test("checks every workflow file and ignores other files", () => {
  const root = tree();
  writeTree(root, {
    ".github/workflows/b.yaml": goodWorkflow.replace("run: nix develop -c just check", "run: make"),
    ".github/workflows/README.md": "run: anything\n",
  });
  assert.deepEqual(found(root), [".github/workflows/b.yaml:19: actions.run-step"]);
});
