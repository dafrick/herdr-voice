import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../../lib/fixture.ts";
import { mergeGraph } from "./graph.ts";
import type { StepRecord } from "./graph.ts";
import { decodeCache, explainDifference, gifDifference, inPool, realTools, sharedStepDifferences, writeGif, writeJourneys } from "./output.ts";
import type { Demo, GifLook, Tools } from "./output.ts";

const step = (id: string, extra: Partial<StepRecord> = {}): StepRecord => ({ id, kind: "you", title: `Step ${id}`, checks: [], ...extra });
const paths = (lastTitle = "Shows Hello") => [
  { name: "A greets", steps: [step("open"), step("hello", { kind: "outcome", title: lastTitle, branch: "greet", checks: ["note Hello"] })] },
  { name: "B waves", steps: [step("open"), step("waved", { kind: "outcome", title: "Shows Waved", branch: "wave", checks: ["note Waved"] })] },
];

/** Fake tools: "screenshots" are text files, similar when their first line matches; a GIF lists its frames' text. */
const fake: Tools & { gifs: number; captions: string[]; looks: (GifLook | undefined)[] } = {
  gifs: 0,
  similar: (a, b) => readFileSync(a, "utf8").split("\n")[0] === readFileSync(b, "utf8").split("\n")[0],
  captions: [] as string[],
  looks: [] as (GifLook | undefined)[],
  async gif(frames, out, look) {
    this.gifs++;
    this.captions.push(...frames.map((f) => f.caption));
    this.looks.push(look);
    writeFileSync(out, frames.map((f) => `${readFileSync(f.file, "utf8")}${f.hold ? `@${f.hold}` : ""}`).join("|"));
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

test("writes the graph, storyboard, one screenshot per step, a GIF per path and the index", async () => {
  const out = makeTree({});
  const changed = await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shotsDir({ open: "o", hello: "h", waved: "w" }), fake);
  assert.deepEqual(changed, [
    "index.html", "sample-a-greets.gif", "sample-b-waves.gif", "sample.html", "sample.json",
    "sample/hello.png", "sample/open.png", "sample/waved.png",
  ]);
  assert.equal(readFileSync(join(out, "sample-a-greets.gif"), "utf8"), "o|h");
  // Each GIF frame is captioned with its step's number and title, so what the person does shows.
  assert.ok(fake.captions.some((c) => /^1\/2 · /.test(c)), fake.captions.join(", "));
});

test("a rerun within tolerance changes nothing; a screenshot beyond it is replaced with its GIFs", async () => {
  const out = makeTree({});
  const graphs = [mergeGraph("sample", "Sample", paths())];
  await writeJourneys(out, "Journeys", graphs, shotsDir({ open: "o", hello: "h", waved: "w" }), fake);
  // Same first line: within tolerance, so the old bytes stay.
  assert.deepEqual(await writeJourneys(out, "Journeys", graphs, shotsDir({ open: "o\nnoise", hello: "h", waved: "w" }), fake), []);
  assert.equal(readFileSync(join(out, "sample/open.png"), "utf8"), "o");
  // Only the path through the changed step gets a new GIF.
  assert.deepEqual(await writeJourneys(out, "Journeys", graphs, shotsDir({ open: "o", hello: "H", waved: "w" }), fake), [
    "sample-a-greets.gif", "sample/hello.png",
  ]);
});

test("files of a removed step or journey are deleted", async () => {
  const out = makeTree({});
  await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shotsDir({ open: "o", hello: "h", waved: "w" }), fake);
  writeFileSync(join(out, "old.html"), "stale");
  const changed = await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths().slice(0, 1))], shotsDir({ open: "o", hello: "h" }), fake);
  assert.ok(changed.includes("old.html") && changed.includes("sample/waved.png") && changed.includes("sample-b-waves.gif"));
  assert.ok(!existsSync(join(out, "sample/waved.png")));
});

const hasMagick = spawnSync("magick", ["-version"]).status === 0;
const needsGifTools = (!hasMagick || !process.env.EARFUL_JOURNEY_FONT) && "no ImageMagick or journey font (dev shell)";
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

test("ImageMagick: a picture rewritten in place is decoded again, not taken from the decode cache", { skip: !hasMagick && "no ImageMagick (macOS shell)" }, () => {
  const dir = makeTree({});
  const a = join(dir, "a.png");
  const b = join(dir, "b.png");
  spawnSync("magick", ["-size", "400x300", "xc:white", a]);
  spawnSync("magick", ["-size", "400x300", "xc:white", b]);
  assert.equal(realTools.similar(a, b), true);
  // The same size and name, other pixels: keepShot copies over a kept screenshot like this.
  spawnSync("magick", ["-size", "400x300", "xc:black", b]);
  assert.equal(realTools.similar(a, b), false);
});

test("ImageMagick: the decode cache holds no more bytes than its limit, dropping the least recently used", { skip: !hasMagick && "no ImageMagick (macOS shell)" }, () => {
  const dir = makeTree({});
  const saved = decodeCache.limitBytes;
  const picture = 100 * 100 * 3;
  decodeCache.limitBytes = 3 * picture;
  try {
    const files = ["red", "green", "blue", "white", "black"].map((c) => {
      const f = join(dir, `${c}.png`);
      spawnSync("magick", ["-size", "100x100", `xc:${c}`, f]);
      return f;
    });
    for (let i = 1; i < files.length; i++) realTools.similar(files[i - 1], files[i]);
    assert.ok(decodeCache.held().bytes <= decodeCache.limitBytes, JSON.stringify(decodeCache.held()));
    assert.equal(decodeCache.held().pictures, 3);
  } finally {
    decodeCache.limitBytes = saved;
  }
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

/** The demo of the sample journey's first path: a frame inside "hello" for 80 ms, then its screenshot for 2 s. */
function sampleDemo(out: string): Demo {
  const frames = [{ shot: "open", caption: "Open" }, { shot: "hello.1", caption: "Typing", hold: 80 }, { shot: "hello", caption: "Hello", hold: 2000 }];
  return { out, journey: { name: "sample", look: { width: 800 }, frames } };
}

test("the demo GIF has the frames inside steps with their times, and its frames are kept next to the screenshots", async () => {
  // The demo GIF sits next to the output folder: keep both inside this test's own temp folder, so parallel runs never share it.
  const out = join(makeTree({}), "docs");
  mkdirSync(out);
  const demo = sampleDemo(join(out, "../demo.gif"));
  const shots = shotsDir({ open: "o", hello: "h", "hello.1": "t", waved: "w" });
  const changed = await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shots, fake, demo);
  assert.ok(changed.includes("sample/hello.1.png") && changed.includes("../demo.gif"), changed.join(", "));
  assert.equal(readFileSync(demo.out, "utf8"), "o|t@80|h@2000");
  assert.deepEqual(fake.looks.at(-1), { width: 800 });
  // Within tolerance: nothing changes, the demo GIF included.
  const again = shotsDir({ open: "o", hello: "h\nnoise", "hello.1": "t\nnoise", waved: "w" });
  assert.deepEqual(await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], again, fake, demo), []);
  // A changed frame is replaced, and the demo GIF with it.
  const changedFrame = shotsDir({ open: "o", hello: "h", "hello.1": "T", waved: "w" });
  assert.deepEqual(await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], changedFrame, fake, demo), ["../demo.gif", "sample/hello.1.png"]);
});

test("without a demo journey, a demo GIF left over is removed", async () => {
  const out = makeTree({});
  mkdirSync(join(out, "docs"));
  const gif = join(out, "demo.gif");
  writeFileSync(gif, "old");
  const changed = await writeJourneys(join(out, "docs"), "Journeys", [mergeGraph("sample", "Sample", paths())], shotsDir({ open: "o", hello: "h", waved: "w" }), fake, { out: gif, journey: null });
  assert.ok(changed.includes("../demo.gif"));
  assert.ok(!existsSync(gif));
});

test("the demo GIF: frames keep their own time and the crop (ImageMagick and ffmpeg)", { skip: needsGifTools }, async () => {
  const dir = makeTree({});
  const img = (name: string, color: string) => {
    const f = join(dir, name);
    spawnSync("magick", ["-size", "1100x705", `xc:${color}`, f]);
    return f;
  };
  const out = join(dir, "demo.gif");
  await realTools.gif([{ file: img("a.png", "white"), caption: "A", hold: 1500 }, { file: img("b.png", "black"), caption: "B", hold: 70 }], out,
    { width: 800, crop: { x: 230, y: 0, width: 870, height: 705 } });
  const frames = spawnSync("magick", ["identify", "-format", "%T %W\n", out], { encoding: "utf8" }).stdout.trim().split("\n");
  // Delays in hundredths of a second, exact; the page is 800 px wide.
  assert.deepEqual(frames.slice(0, 2), ["150 800", "7 800"]);
});

/** Runs `body` with the temp folder (os.tmpdir) set to a fresh one of its own, and returns what is left in it. */
async function inOwnTmp(body: (tmp: string) => Promise<void>): Promise<string[]> {
  const tmp = makeTree({});
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    await body(tmp);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
  return readdirSync(tmp);
}

/** A real ffmpeg failure: a GIF too wide to scale to, after ffmpeg has opened its output. */
const tooWide: GifLook = { width: 99_999_999 };

test("a GIF that ffmpeg fails to write leaves no file at its name, not even a truncated one, and no temporary file", { skip: needsGifTools }, async () => {
  const dir = makeTree({});
  const frame = join(dir, "frame.png");
  assert.equal(spawnSync("magick", ["-size", "1100x705", "-seed", "3", "plasma:", "-depth", "8", frame]).status, 0);
  const out = join(dir, "out", "a.gif");
  mkdirSync(join(dir, "out"));
  await assert.rejects(writeGif([{ file: frame, caption: "1/1 · Step" }], out, tooWide), /ffmpeg failed/);
  assert.deepEqual(readdirSync(join(dir, "out")), []);
});

test("a GIF that ffmpeg fails to write keeps the good GIF already at its name", { skip: needsGifTools }, async () => {
  const dir = makeTree({ "a.gif": "the GIF of an earlier run" });
  const frame = join(dir, "frame.png");
  assert.equal(spawnSync("magick", ["-size", "1100x705", "-seed", "3", "plasma:", "-depth", "8", frame]).status, 0);
  await assert.rejects(writeGif([{ file: frame, caption: "1/1 · Step" }], join(dir, "a.gif"), tooWide), /ffmpeg failed/);
  assert.equal(readFileSync(join(dir, "a.gif"), "utf8"), "the GIF of an earlier run");
  assert.deepEqual(readdirSync(dir).sort(), ["a.gif", "frame.png"]);
});

test("a real GIF failure in the pool leaves no temporary folders and no processes behind", { skip: needsGifTools }, async () => {
  const dir = makeTree({});
  const frame = join(dir, "frame.png");
  assert.equal(spawnSync("magick", ["-size", "1100x705", "-seed", "3", "plasma:", "-depth", "8", frame]).status, 0);
  const left = await inOwnTmp(async () => {
    const jobs = [0, 1, 2, 3, 4, 5].map((i) => () =>
      writeGif([{ file: frame, caption: `${i}` }, { file: frame, caption: `${i}` }], join(dir, `${i}.gif`), i === 1 ? tooWide : undefined));
    await assert.rejects(inPool(jobs, 3), /ffmpeg failed/);
  });
  assert.deepEqual(left, [], "temporary folders left behind");
  const children = spawnSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" }).stdout.trim();
  assert.equal(children, "", "processes left behind");
  assert.ok(!readdirSync(dir).some((f) => f.startsWith(".") || f === "1.gif"), readdirSync(dir).join(" "));
});

test("ImageMagick and ffmpeg run on one thread each, so the pool's bound is how many run at once", { skip: needsGifTools }, async () => {
  const dir = makeTree({});
  const frame = join(dir, "frame.png");
  assert.equal(spawnSync("magick", ["-size", "200x100", "xc:gray", frame]).status, 0);
  // Stand-ins that note their thread settings, then run the real tool.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const cmd of ["magick", "ffmpeg"]) {
    const real = spawnSync("bash", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(bin, cmd), `#!/usr/bin/env bash\necho "${cmd} MAGICK_THREAD_LIMIT=$MAGICK_THREAD_LIMIT $*" >> ${JSON.stringify(join(dir, "log"))}\nexec ${JSON.stringify(real)} "$@"\n`);
    chmodSync(join(bin, cmd), 0o755);
  }
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    await writeGif([{ file: frame, caption: "1/1 · Step" }], join(dir, "a.gif"));
  } finally {
    process.env.PATH = saved;
  }
  const log = readFileSync(join(dir, "log"), "utf8").trim().split("\n");
  assert.ok(log.length >= 2, log.join("\n"));
  for (const line of log) assert.match(line, /MAGICK_THREAD_LIMIT=1 /, line);
  const ffmpeg = log.find((l) => l.startsWith("ffmpeg "))!;
  assert.match(ffmpeg, / -filter_threads 1 /);
  assert.match(ffmpeg, / -threads 1 /);
});

test("GIFs from 24-bit BMP frames are the GIFs from 24-bit PNG frames, also for frames of two colours and mixed ones", { skip: needsGifTools }, async () => {
  const dir = makeTree({});
  const img = (name: string, args: string[]) => {
    const f = join(dir, name);
    assert.equal(spawnSync("magick", ["-size", "1100x705", ...args, "-depth", "8", f]).status, 0);
    return f;
  };
  const two = img("two.png", ["xc:white", "-fill", "black", "-draw", "rectangle 0,0 500,300"]);
  const inverse = img("inverse.png", ["xc:black", "-fill", "white", "-draw", "rectangle 0,0 500,300"]);
  const busy = img("busy.png", ["-seed", "3", "plasma:"]);
  for (const [name, files] of [["two colours", [two, inverse]], ["many colours then two", [busy, two]]] as const) {
    for (const look of [undefined, { width: 800, crop: { x: 230, y: 0, width: 870, height: 705 } }]) {
      const frames = files.map((file, i) => ({ file, caption: `${i + 1}/2 · Step`, hold: 500 }));
      await writeGif(frames, join(dir, "png.gif"), look, "png24");
      await writeGif(frames, join(dir, "bmp.gif"), look);
      assert.ok(readFileSync(join(dir, "bmp.gif")).equals(readFileSync(join(dir, "png.gif"))), `${name}${look ? ", demo" : ""}`);
    }
  }
});

test("a demo GIF inside the output folder is kept there, next to the storyboards", async () => {
  const out = makeTree({});
  const demo = sampleDemo(join(out, "demo.gif"));
  const shots = shotsDir({ open: "o", hello: "h", "hello.1": "t", waved: "w" });
  await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shots, fake, demo);
  assert.equal(readFileSync(join(out, "demo.gif"), "utf8"), "o|t@80|h@2000");
  assert.deepEqual(await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shots, fake, demo), []);
  assert.ok(existsSync(join(out, "demo.gif")));
});

/** A GIF of 400 x 300 frames: each a list of ImageMagick draw arguments, with its delay in 1/100 s. */
function gif(dir: string, name: string, frames: { draw: string[]; delay: number }[]): string {
  const out = join(dir, name);
  // Each frame drawn in parentheses, so a draw applies to it alone; `-delay` before it sets its time.
  const r = spawnSync("magick", [...frames.flatMap((f) => ["-delay", String(f.delay), "(", "-size", "400x300", "xc:white", ...f.draw, ")"]), "-loop", "0", out]);
  assert.equal(r.status, 0, String(r.stderr));
  return out;
}

test("demo GIFs are compared frame by frame: a pixel off passes; a changed area, a missing frame or another time fails", { skip: !hasMagick && "no ImageMagick (macOS shell)" }, () => {
  const dir = makeTree({});
  const black = (box: string) => ["-fill", "black", "-draw", `rectangle ${box}`];
  const committed = gif(dir, "committed.gif", [{ draw: [], delay: 100 }, { draw: black("0,0 9,9"), delay: 7 }]);
  const speck = gif(dir, "speck.gif", [{ draw: ["-fill", "black", "-draw", "point 200,200"], delay: 100 }, { draw: black("0,0 9,9"), delay: 7 }]);
  const area = gif(dir, "area.gif", [{ draw: [], delay: 100 }, { draw: black("0,0 99,99"), delay: 7 }]);
  const short = gif(dir, "short.gif", [{ draw: [], delay: 100 }]);
  const slow = gif(dir, "slow.gif", [{ draw: [], delay: 100 }, { draw: black("0,0 9,9"), delay: 8 }]);
  assert.equal(gifDifference(committed, committed), null);
  assert.equal(gifDifference(committed, speck), null);
  assert.match(gifDifference(committed, area)!, /frame 2 differs/);
  assert.match(gifDifference(committed, short)!, /2 frames, now 1/);
  assert.match(gifDifference(committed, slow)!, /frame 2 shows for 70 ms, now 80 ms/);
});

test("the GIF pool runs every job, at most `limit` at once, and returns their results in order", async () => {
  let running = 0;
  let most = 0;
  const job = (n: number) => async () => {
    running++;
    most = Math.max(most, running);
    await new Promise((r) => setImmediate(r));
    running--;
    return n;
  };
  assert.deepEqual(await inPool([1, 2, 3, 4, 5, 6, 7].map(job), 3), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(most, 3);
  assert.deepEqual(await inPool([], 3), []);
});

test("after a job fails the GIF pool starts no other, lets the running ones finish, then throws the first error", async () => {
  const started: number[] = [];
  let finished = 0;
  const job = (n: number) => async () => {
    started.push(n);
    await new Promise((r) => setImmediate(r));
    if (n === 1) throw new Error("ffmpeg failed on 1");
    finished++;
  };
  await assert.rejects(inPool([1, 2, 3, 4, 5].map(job), 2), /ffmpeg failed on 1/);
  assert.deepEqual(started, [1, 2]);
  assert.equal(finished, 1, "job 2, already running, finished before the pool threw");
});

test("the paths' GIFs are written side by side, as many at once as the workers allow", async () => {
  let running = 0;
  let most = 0;
  const slow: Tools = {
    similar: fake.similar,
    async gif(frames, out) {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setImmediate(r));
      writeFileSync(out, frames.map((f) => f.caption).join("|"));
      running--;
    },
  };
  for (const workers of [1, 2]) {
    most = 0;
    const out = makeTree({});
    await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shotsDir({ open: "o", hello: "h", waved: "w" }), slow, undefined, undefined, workers);
    assert.equal(most, workers);
    assert.equal(readdirSync(out).filter((f) => f.endsWith(".gif")).length, 2);
  }
});
