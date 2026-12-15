import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeGraph, slug } from "./graph.ts";
import type { PathRecord, StepRecord } from "./graph.ts";

const step = (id: string, extra: Partial<StepRecord> = {}): StepRecord => ({
  id,
  kind: "you",
  title: `Step ${id}`,
  checks: [],
  ...extra,
});

/** The spec's example: two paths share their first three steps and differ at a check. */
const twoPaths: PathRecord[] = [
  { name: "B waves", steps: [step("a"), step("b"), step("c"), step("waved", { kind: "check", branch: "wave", checks: ["note Waved"] })] },
  { name: "A greets", steps: [step("a"), step("b"), step("c"), step("hello", { kind: "check", branch: "greet", checks: ["note Hello"] })] },
];

test("shared steps become one node each; the differing check is two nodes with a branch edge each", () => {
  const g = mergeGraph("sample", "Sample", twoPaths);
  assert.deepEqual(g.nodes.map((n) => n.id), ["a", "b", "c", "hello", "waved"]);
  assert.deepEqual(g.nodes.map((n) => [n.column, n.row]), [[0, 0], [1, 0], [2, 0], [3, 0], [3, 1]]);
  assert.deepEqual(g.edges.map((e) => `${e.from}>${e.to}:${e.branch ?? ""}:${e.paths.join("|")}`), [
    "a>b::a-greets|b-waves",
    "b>c::a-greets|b-waves",
    "c>hello:greet:a-greets",
    "c>waved:wave:b-waves",
  ]);
  // Paths are sorted by name, whatever order the tests ran in.
  assert.deepEqual(g.paths.map((p) => [p.slug, p.steps.join(",")]), [
    ["a-greets", "a,b,c,hello"],
    ["b-waves", "a,b,c,waved"],
  ]);
  assert.deepEqual(g.nodes.find((n) => n.id === "a")?.paths, ["a-greets", "b-waves"]);
});

test("the graph does not depend on the order the paths arrive in", () => {
  assert.deepEqual(mergeGraph("s", "S", twoPaths), mergeGraph("s", "S", [...twoPaths].reverse()));
});

test("a step reached by two branches is one node with two incoming edges", () => {
  const g = mergeGraph("s", "S", [
    { name: "one", steps: [step("start"), step("x", { branch: "x" }), step("end")] },
    { name: "two", steps: [step("start"), step("y", { branch: "y" }), step("end")] },
  ]);
  assert.deepEqual(g.edges.filter((e) => e.to === "end").map((e) => e.from), ["x", "y"]);
  assert.equal(g.nodes.find((n) => n.id === "end")?.column, 2);
});

test("columns follow the longest way in, so a merge sits right of both branches", () => {
  const g = mergeGraph("s", "S", [
    { name: "long", steps: [step("s"), step("l1"), step("l2"), step("end")] },
    { name: "short", steps: [step("s"), step("end")] },
  ]);
  assert.equal(g.nodes.find((n) => n.id === "end")?.column, 3);
});

test("a step id used with two different titles fails and names both paths", () => {
  assert.throws(
    () => mergeGraph("s", "S", [
      { name: "one", steps: [step("a")] },
      { name: "two", steps: [step("a", { title: "Other" })] },
    ]),
    /step "a" differs between paths "one" and "two": title/,
  );
});

test("a step id used twice in one path fails", () => {
  assert.throws(() => mergeGraph("s", "S", [{ name: "one", steps: [step("a"), step("a")] }]), /step "a" comes twice in path "one"/);
});

test("the same edge with two branch names fails", () => {
  assert.throws(
    () => mergeGraph("s", "S", [
      { name: "one", steps: [step("a"), step("b", { branch: "x" })] },
      { name: "two", steps: [step("a"), step("b", { branch: "y" })] },
    ]),
    /differs between paths "one" and "two": branch/,
  );
});

test("two paths with the same slug fail", () => {
  assert.throws(() => mergeGraph("s", "S", [{ name: "A b", steps: [step("a")] }, { name: "a-b", steps: [step("a")] }]), /same file name/);
});

test("slug", () => {
  assert.equal(slug("Copy to the clipboard!"), "copy-to-the-clipboard");
  assert.equal(slug("  Ünïcode  & more "), "n-code-more");
});
