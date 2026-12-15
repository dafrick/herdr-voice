import { test } from "node:test";
import assert from "node:assert/strict";
import { get, parseYaml, unsupported, YamlError } from "./yaml.ts";
import type { Node } from "./yaml.ts";

/** The node as plain data, for comparing. */
function plain(node: Node | undefined): unknown {
  if (!node) return undefined;
  if (node.kind === "scalar") return node.value;
  if (node.kind === "seq") return node.items.map(plain);
  return Object.fromEntries(node.entries.map((e) => [e.key, plain(e.value)]));
}

test("reads block mappings, sequences and scalars", () => {
  const doc = parseYaml(`# comment
name: CI
"on":
  push:
    branches: [main]
jobs:
  a:
    steps:
      - uses: x/y@abc # v1
        with:
          k: 'it''s'
      -   run: "a \\"b\\""
      - run: |
          one
            two

          three
        name: multi
list:
- a
- b
empty:
`);
  assert.deepEqual(plain(doc), {
    name: "CI",
    on: { push: { branches: "[main]" } },
    jobs: { a: { steps: [{ uses: "x/y@abc", with: { k: "it's" } }, { run: 'a "b"' }, { run: "one\n  two\n\nthree", name: "multi" }] } },
    list: ["a", "b"],
    empty: "",
  });
  const uses = get((get(get(get(doc, "jobs"), "a"), "steps") as { items: Node[] }).items[0], "uses");
  assert.equal(uses?.kind === "scalar" && uses.comment, "v1");
  assert.equal(uses?.line, 9);
});

test("keeps a # inside a value and a quoted string", () => {
  assert.deepEqual(plain(parseYaml("a: x#y\nb: 'p # q' # c\n")), { a: "x#y", b: "p # q" });
});

test("reports bad indentation and tabs with their line", () => {
  assert.throws(() => parseYaml("a:\n    b: 1\n  c: 2\n"), (e: YamlError) => e.line === 3);
  assert.throws(() => parseYaml("a:\n\tb: 1\n"), (e: YamlError) => e.line === 2);
});

test("finds anchors, aliases, merge keys and tags, but not inside strings or block scalars", () => {
  assert.deepEqual(unsupported("a: &x 1\nb: *x\nc:\n  <<: *x\nd: !tag v\n"), [
    { line: 1, what: "an anchor" },
    { line: 2, what: "an alias" },
    { line: 4, what: "an alias" },
    { line: 4, what: "a merge key" },
    { line: 5, what: "a tag" },
  ]);
  assert.deepEqual(unsupported("a: 'x &y *z'\nrun: |\n  echo *x && !y\nif: contains(needs.*.result, 'failure')\n"), []);
});
