import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../../lib/fixture.ts";
import { mergeGraph } from "./graph.ts";
import type { StepRecord } from "./graph.ts";
import { differences, explainDifference, journeyOf, realTools, sharedStepDifferences, writeJourneys } from "./output.ts";
import type { Tools } from "./output.ts";

const step = (id: string, extra: Partial<StepRecord> = {}): StepRecord => ({ id, kind: "you", title: `Step ${id}`, checks: [], ...extra });
const paths = (lastTitle = "Shows Hello") => [
  { name: "A greets", steps: [step("open"), step("hello", { kind: "outcome", title: lastTitle, branch: "greet", checks: ["note Hello"] })] },
  { name: "B waves", steps: [step("open"), step("waved", { kind: "outcome", title: "Shows Waved", branch: "wave", checks: ["note Waved"] })] },
];

/** Fake tools: "screenshots" are text files, similar when their first line matches; a GIF lists its frames' text. */
const fake: Tools & { gifs: number; captions: string[] } = {
  gifs: 0,
  similar: (a, b) => readFileSync(a, "utf8").split("\n")[0] === readFileSync(b, "utf8").split("\n")[0],
  captions: [] as string[],
  gif(frames, out) {
    this.gifs++;
    this.captions.push(...frames.map((f) => f.caption));
    writeFileSync(out, frames.map((f) => readFileSync(f.file, "utf8")).join("|"));
  },
};

function shotsDir(content: Record<string, string>): Map<string, Map<string, string>> {
  const dir = makeTree({});
  const m = new Map<string, string>();
  for (const [id, text] of Object.entries(content)) {
    writeFileSync(join(dir, `${id}.png`), text);
    m.set(id, join(dir, `${id}.png`));
  }
  return new Map([["sample", m]]);
}

test("writes the graph, storyboard, one screenshot per step, a GIF per path and the index", () => {
  const out = makeTree({});
  const changed = writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shotsDir({ open: "o", hello: "h", waved: "w" }), fake);
  assert.deepEqual(changed, [
    "index.html", "sample-a-greets.gif", "sample-b-waves.gif", "sample.html", "sample.json",
    "sample/hello.png", "sample/open.png", "sample/waved.png",
  ]);
  assert.equal(readFileSync(join(out, "sample-a-greets.gif"), "utf8"), "o|h");
  // Each GIF frame is captioned with its step's number and title, so what the person does shows.
  assert.ok(fake.captions.some((c) => /^1\/2 · /.test(c)), fake.captions.join(", "));
});

test("a rerun within tolerance changes nothing; a screenshot beyond it is replaced with its GIFs", () => {
  const out = makeTree({});
  const graphs = [mergeGraph("sample", "Sample", paths())];
  writeJourneys(out, "Journeys", graphs, shotsDir({ open: "o", hello: "h", waved: "w" }), fake);
  // Same first line: within tolerance, so the old bytes stay.
  assert.deepEqual(writeJourneys(out, "Journeys", graphs, shotsDir({ open: "o\nnoise", hello: "h", waved: "w" }), fake), []);
  assert.equal(readFileSync(join(out, "sample/open.png"), "utf8"), "o");
  // Only the path through the changed step gets a new GIF.
  assert.deepEqual(writeJourneys(out, "Journeys", graphs, shotsDir({ open: "o", hello: "H", waved: "w" }), fake), [
    "sample-a-greets.gif", "sample/hello.png",
  ]);
});

test("files of a removed step or journey are deleted", () => {
  const out = makeTree({});
  writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shotsDir({ open: "o", hello: "h", waved: "w" }), fake);
  writeFileSync(join(out, "old.html"), "stale");
  const changed = writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths().slice(0, 1))], shotsDir({ open: "o", hello: "h" }), fake);
  assert.ok(changed.includes("old.html") && changed.includes("sample/waved.png") && changed.includes("sample-b-waves.gif"));
  assert.ok(!existsSync(join(out, "sample/waved.png")));
});

test("a changed step shows as a difference in the graph and the storyboard, named by journey", () => {
  const committed = makeTree({});
  writeJourneys(committed, "Journeys", [mergeGraph("sample", "Sample", paths())], shotsDir({ open: "o", hello: "h", waved: "w" }), fake);
  const rerun = makeTree({});
  cpSync(committed, rerun, { recursive: true });
  writeJourneys(rerun, "Journeys", [mergeGraph("sample", "Sample", paths("Says hello"))], shotsDir({ open: "o", hello: "h", waved: "w" }), fake);
  const diff = differences(committed, rerun);
  // The GIFs are rewritten too, but from the same frames, so their bytes match.
  assert.deepEqual(diff.map((d) => `${d.problem} ${d.file}`), ["changed sample.html", "changed sample.json"]);
  assert.equal(journeyOf(diff[0].file, ["sample", "sample-more"]), "sample");
  assert.equal(journeyOf("sample-more.json", ["sample", "sample-more"]), "sample-more");
  assert.equal(journeyOf("index.html", ["sample"]), null);
});

test("differences finds missing, extra and changed files", () => {
  const a = makeTree({});
  const b = makeTree({});
  writeFileSync(join(a, "same"), "1");
  writeFileSync(join(b, "same"), "1");
  writeFileSync(join(a, "stale"), "1");
  writeFileSync(join(b, "new"), "1");
  writeFileSync(join(a, "edited"), "1");
  writeFileSync(join(b, "edited"), "2");
  assert.deepEqual(differences(a, b), [
    { file: "edited", problem: "changed" },
    { file: "new", problem: "missing" },
    { file: "stale", problem: "extra" },
  ]);
});

const hasMagick = spawnSync("magick", ["-version"]).status === 0;
test("ImageMagick: a few changed pixels are within tolerance, a changed area is not", { skip: !hasMagick && "no ImageMagick (macOS shell)" }, () => {
  const dir = makeTree({});
  const img = (name: string, draw: string[]) => {
    const f = join(dir, name);
    spawnSync("magick", ["-size", "400x300", "xc:white", ...draw, f]);
    return f;
  };
  const base = img("base.png", []);
  const speck = img("speck.png", ["-fill", "black", "-draw", "point 10,10"]);
  const block = img("block.png", ["-fill", "black", "-draw", "rectangle 0,0 60,60"]);
  const small = join(dir, "small.png");
  spawnSync("magick", ["-size", "200x300", "xc:white", small]);
  assert.equal(realTools.similar(base, speck), true);
  assert.equal(realTools.similar(base, block), false);
  assert.equal(realTools.similar(base, small), false);
});

test("a shared step that looks different on another path is reported, naming both paths", () => {
  const g = mergeGraph("sample", "Sample", paths());
  const a = shotsDir({ open: "o", hello: "h" }).get("sample")!;
  const same = shotsDir({ open: "o\nnoise", waved: "w" }).get("sample")!;
  const other = shotsDir({ open: "O", waved: "w" }).get("sample")!;
  assert.deepEqual(sharedStepDifferences(g, new Map([["A greets", a], ["B waves", same]]), fake), []);
  assert.deepEqual(sharedStepDifferences(g, new Map([["A greets", a], ["B waves", other]]), fake).map((d) => d.message), [
    'step "open" looks different in path "B waves" than in "A greets"',
  ]);
});

test("a screenshot difference is explained: pixel count, where, and both shots with a diff image saved", { skip: !hasMagick && "no ImageMagick (macOS shell)" }, () => {
  const dir = makeTree({});
  const img = (name: string, draw: string[]) => {
    const f = join(dir, name);
    spawnSync("magick", ["-size", "1100x705", "xc:white", ...draw, f]);
    return f;
  };
  const a = img("a.png", []);
  const b = img("b.png", ["-fill", "black", "-draw", "rectangle 880,0 1099,99"]);
  const text = explainDifference(a, b, join(dir, "out"), "sample-start");
  assert.match(text, /^22000 of 775500 pixels differ within x 880-1099, y 0-99 \(of 1100 x 705\); saved /);
  for (const k of ["a", "b", "diff"]) assert.ok(existsSync(join(dir, "out", `sample-start-${k}.png`)), k);
});
