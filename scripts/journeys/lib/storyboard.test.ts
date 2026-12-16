import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeGraph } from "./graph.ts";
import type { StepRecord } from "./graph.ts";
import { escapeHtml, renderIndex, renderStoryboard } from "./storyboard.ts";

const step = (id: string, extra: Partial<StepRecord> = {}): StepRecord => ({ id, kind: "you", title: `Step ${id}`, checks: [], ...extra });
const graph = mergeGraph("sample", "Sample <journey>", [
  { name: "A greets", steps: [step("a"), step("b"), step("c"), step("hello", { kind: "check", branch: "greet", checks: ['note "Hello"'] })] },
  { name: "B waves", steps: [step("a"), step("b"), step("c"), step("waved", { kind: "check", branch: "wave", checks: ['note "Waved"'] })] },
]);

test("the storyboard has one card per step, each with its screenshot, and a GIF link per path", () => {
  const html = renderStoryboard(graph);
  for (const id of ["a", "b", "c", "hello", "waved"]) {
    assert.equal(html.split(`id="step-${id}"`).length - 1, 1, id);
    assert.ok(html.includes(`src="sample/${id}.png"`), id);
  }
  assert.ok(html.includes('href="sample-a-greets.gif"'));
  assert.ok(html.includes('href="sample-b-waves.gif"'));
  // Both branches are labelled; shared steps carry both paths, so clicking one follows both.
  assert.ok(html.includes(">greet</text>") && html.includes(">wave</text>"));
  assert.ok(html.includes('id="step-a" data-paths="a-greets b-waves"'));
});

test("titles and checks are escaped, also inside the embedded data", () => {
  const html = renderStoryboard(graph);
  assert.ok(html.includes("<title>Sample &lt;journey&gt;</title>"));
  assert.ok(html.includes("<li>note &quot;Hello&quot;</li>"));
  assert.ok(!html.includes("<journey>"));
});

test("the same graph gives the same bytes", () => {
  assert.equal(renderStoryboard(graph), renderStoryboard(structuredClone(graph)));
  assert.equal(renderIndex("Journeys", [graph]), renderIndex("Journeys", [structuredClone(graph)]));
});

test("the index links each storyboard and shows each path's GIF", () => {
  const html = renderIndex("Journeys", [graph]);
  assert.ok(html.includes('href="sample.html"'));
  assert.ok(html.includes('src="sample-a-greets.gif"') && html.includes('src="sample-b-waves.gif"'));
});

test("escapeHtml", () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
});

test("the step data is a script literal, not text read back from the page, and cannot close the script", () => {
  const g = mergeGraph("sample", "Sample", [{ name: "A", steps: [step("a", { title: "</script><b>x</b>" })] }]);
  const html = renderStoryboard(g);
  assert.ok(html.includes("<script>const data = {"));
  assert.ok(!html.includes("textContent);"));
  assert.equal(html.split("</script>").length - 1, 1);
});
