import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../../lib/fixture.ts";
import { mergeGraph } from "./graph.ts";
import type { StepRecord } from "./graph.ts";
import { arrowPoints, boardArgs, decodeCache, drawArgs, explainDifference, gifDifference, inPool, pictureDifference, realTools, ringPoints, sharedStepDifferences, writeGif, writeJourneys } from "./output.ts";
import type { GifLook, Pictures, Tools } from "./output.ts";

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
  async apng(frames, out, look) {
    this.looks.push(look);
    writeFileSync(out, `apng:${frames.map((f) => `${readFileSync(f.file, "utf8")}${f.hold ? `@${f.hold}` : ""}${f.pointer ? `^${f.pointer.join(",")}` : ""}`).join("|")}`);
  },
  async still(frame, out, look) {
    this.looks.push(look);
    writeFileSync(out, `still:${readFileSync(frame.file, "utf8")}`);
  },
  async board(frames, out, look) {
    this.looks.push(look);
    writeFileSync(out, `board:${frames.map((f) => readFileSync(f.file, "utf8")).join("|")}`);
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

/**
 * The pictures of the sample journey's first path: a GIF with a frame inside "hello" for 80 ms, then its screenshot
 * for 2 s; an APNG of the same with a pointer on that frame; and a still of "open".
 */
function samplePictures(dir: string): Pictures {
  const frames = [{ shot: "open", caption: "Open" }, { shot: "hello.1", caption: "Typing", hold: 80 }, { shot: "hello", caption: "Hello", hold: 2000 }];
  const look = { width: 800 };
  return {
    dir,
    jobs: [
      { journey: "sample", picture: { file: "docs/demo.gif", kind: "gif" }, look, frames },
      { journey: "sample", picture: { file: "preview.png", kind: "apng" }, look, frames: frames.map((f, i) => (i === 1 ? { ...f, pointer: [3, 4] as [number, number] } : f)) },
      { journey: "sample", picture: { file: "docs/open.png", kind: "still", step: "open" }, look, frames: [frames[0]] },
      { journey: "sample", picture: { file: "docs/board.png", kind: "board" }, look, frames: [frames[2], frames[0]] },
    ],
  };
}

test("pictures: frames inside steps with their times and pointers, kept next to the screenshots; reruns within tolerance change nothing", async () => {
  // The pictures folder sits next to the output folder: keep both inside this test's own temp folder, so parallel runs never share it.
  const out = join(makeTree({}), "docs");
  mkdirSync(out);
  const pictures = samplePictures(join(out, "../pictures"));
  const shots = shotsDir({ open: "o", hello: "h", "hello.1": "t", waved: "w" });
  const changed = await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shots, fake, pictures);
  for (const f of ["sample/hello.1.png", "../pictures/docs/demo.gif", "../pictures/preview.png", "../pictures/docs/open.png"]) assert.ok(changed.includes(f), changed.join(", "));
  assert.equal(readFileSync(join(pictures.dir, "docs/demo.gif"), "utf8"), "o|t@80|h@2000");
  assert.equal(readFileSync(join(pictures.dir, "preview.png"), "utf8"), "apng:o|t@80^3,4|h@2000");
  assert.equal(readFileSync(join(pictures.dir, "docs/open.png"), "utf8"), "still:o");
  assert.equal(readFileSync(join(pictures.dir, "docs/board.png"), "utf8"), "board:h|o", "a board gets every panel's screenshot, in order");
  assert.deepEqual(fake.looks.at(-1), { width: 800 });
  // Within tolerance: nothing changes, the pictures included.
  const again = shotsDir({ open: "o", hello: "h\nnoise", "hello.1": "t\nnoise", waved: "w" });
  assert.deepEqual(await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], again, fake, pictures), []);
  // A changed frame is replaced, and the animations with it; the still of another step stays.
  const changedFrame = shotsDir({ open: "o", hello: "h", "hello.1": "T", waved: "w" });
  assert.deepEqual(await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], changedFrame, fake, pictures),
    ["../pictures/docs/demo.gif", "../pictures/preview.png", "sample/hello.1.png"]);
});

test("a picture no journey makes any more is removed from the pictures folder inside the output folder", async () => {
  const out = makeTree({});
  mkdirSync(join(out, "pictures/docs"), { recursive: true });
  writeFileSync(join(out, "pictures/docs/demo.gif"), "old");
  const changed = await writeJourneys(out, "Journeys", [mergeGraph("sample", "Sample", paths())], shotsDir({ open: "o", hello: "h", waved: "w" }), fake, { dir: join(out, "pictures"), jobs: [] });
  assert.ok(changed.includes("pictures/docs/demo.gif"));
  assert.ok(!existsSync(join(out, "pictures/docs/demo.gif")));
});

test("a hand-drawn ring: around the box with room to spare, starting top left and running on past its start, the same every time", () => {
  const box = { x: 100, y: 50, width: 200, height: 40 };
  const pts = ringPoints(box);
  assert.deepEqual(pts, ringPoints(box));
  for (const [x, y] of pts) {
    const inside = x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height;
    assert.ok(!inside, `${x},${y} is on the box`);
  }
  const [x0, y0] = pts[0];
  assert.ok(x0 < 200 && y0 < 70, "starts at the upper left");
  const angle = ([x, y]: [number, number]) => Math.atan2(y - 70, x - 200);
  // Past a full turn: the last point is beyond the first, going round.
  assert.ok(angle(pts.at(-1)!) > angle(pts[0]), "runs on past its start");
});

test("a frame is cropped, then drawn on: ring and pointer given in screenshot pixels move with the crop", () => {
  const args = drawArgs({ file: "a.png", caption: "", pointer: [10, 20] }, { width: 400, crop: { x: 5, y: 6, width: 400, height: 250 }, ring: { x: 50, y: 60, width: 30, height: 20 }, scale: 3 });
  assert.equal(args[0], "a.png");
  const draws = args.flatMap((a, i) => (a === "-draw" ? [args[i + 1]] : []));
  assert.match(draws[0], /^stroke-linecap round stroke-linejoin round polyline /);
  assert.match(draws[1], /^polygon 5,14 5,/);
  assert.ok(args.indexOf("-crop") < args.indexOf("-draw"), "drawn after cropping");
  assert.deepEqual(drawArgs({ file: "b.png", caption: "" }), ["b.png"]);
});

test("a header is a band above the canvas, added after the pointer is drawn, its lines in the mono font; it needs a canvas", { skip: !hasMagick && "no ImageMagick (macOS shell)" }, () => {
  const env = { EARFUL_JOURNEY_MONO_FONT: process.env.EARFUL_JOURNEY_MONO_FONT, EARFUL_JOURNEY_MONO_BOLD_FONT: process.env.EARFUL_JOURNEY_MONO_BOLD_FONT };
  process.env.EARFUL_JOURNEY_MONO_FONT = "/fonts/regular.ttf";
  process.env.EARFUL_JOURNEY_MONO_BOLD_FONT = "/fonts/bold.ttf";
  try {
    const header = { height: 100, x: 20, lines: [{ text: "name", size: 40, colour: "#ffffff", bold: true, y: 10 }, { text: "where", size: 20, colour: "#aaaaaa", y: 60 }] };
    // A still frame: drawArgs reads the canvas colour from the file only with a canvas, so give it one it can read.
    const dir = makeTree({});
    const file = join(dir, "f.png");
    spawnSync("magick", ["-size", "1100x705", "xc:#17191c", file]);
    const look = { width: 400, canvas: { width: 400, height: 300, centre: { x: 0, y: 0, width: 100, height: 100 } }, header };
    const args = drawArgs({ file, caption: "", pointer: [10, 20] }, look);
    assert.equal(args[args.indexOf("-extent") + 1].split("+")[0].split("-")[0], "400x200", "the canvas leaves room for the band");
    assert.ok(args.indexOf("-splice") > args.lastIndexOf("-draw"), "the band comes after the pointer, which moves down with the picture");
    assert.equal(args[args.indexOf("-splice") + 1], "0x100");
    const annotations = args.flatMap((a, i) => (a === "-annotate" ? [[args[i - 5], args[i + 1], args[i + 2]]] : []));
    assert.deepEqual(annotations, [["/fonts/bold.ttf", "+20+10", "name"], ["/fonts/regular.ttf", "+20+60", "where"]]);
    assert.throws(() => drawArgs({ file, caption: "" }, { width: 400, header }), /header needs a canvas/);
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a GIF with a header has no caption band: it is as tall as its canvas", { skip: (needsGifTools || !process.env.EARFUL_JOURNEY_MONO_BOLD_FONT) && "no ImageMagick or journey fonts (dev shell)" }, async () => {
  const dir = makeTree({});
  const file = join(dir, "f.png");
  spawnSync("magick", ["-size", "1100x705", "xc:#17191c", file]);
  const header = { height: 100, x: 20, lines: [{ text: "herdr-voice", size: 40, colour: "#e8e9eb", bold: true, y: 20 }] };
  const out = join(dir, "social.gif");
  await writeGif([{ file, caption: "A", hold: 500 }, { file, caption: "B", hold: 500 }], out, { width: 400, canvas: { width: 400, height: 200, centre: { x: 0, y: 0, width: 100, height: 100 } }, header });
  assert.equal(spawnSync("magick", ["identify", "-format", "%W %H\n", out], { encoding: "utf8" }).stdout.trim().split("\n")[0], "400 200");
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

test("an APNG keeps each frame's time, crop and width, its first frame is a still, and it is compared frame by frame", { skip: needsGifTools }, async () => {
  const dir = makeTree({});
  const img = (name: string, color: string) => {
    const f = join(dir, name);
    spawnSync("magick", ["-size", "1100x705", `xc:${color}`, f]);
    return f;
  };
  const [white, black] = [img("w.png", "white"), img("b.png", "black")];
  const look = { width: 435, crop: { x: 230, y: 0, width: 870, height: 705 } };
  const make = async (name: string, hold: number) => {
    const out = join(dir, name);
    await realTools.apng([{ file: white, caption: "A", hold: 1500, pointer: [400, 300] }, { file: black, caption: "B", hold }], out, look);
    return out;
  };
  const a = await make("a.png", 70);
  assert.equal(spawnSync("magick", ["identify", "-format", "%W %H\n", a], { encoding: "utf8" }).stdout.trim().split("\n")[0], "435 353");
  assert.equal(pictureDifference("apng", a, await make("again.png", 70)), null);
  assert.match(pictureDifference("apng", a, await make("slow.png", 80))!, /frame 2 shows for 70 ms, now 80 ms/);
  const still = join(dir, "still.png");
  const stillAgain = join(dir, "still-again.png");
  await realTools.still({ file: white, caption: "" }, still, { width: 870, crop: look.crop, ring: { x: 400, y: 300, width: 60, height: 30 } });
  await realTools.still({ file: white, caption: "" }, stillAgain, { width: 870, crop: look.crop, ring: { x: 400, y: 300, width: 60, height: 30 } });
  assert.ok(readFileSync(still).equals(readFileSync(stillAgain)), "a still is the same bytes each time");
  assert.equal(pictureDifference("still", still, stillAgain), null);
  assert.match(pictureDifference("still", still, a) ?? "", /differs/);
  // A canvas centred on a part at the edge: the part lands in the middle, the background fills what the crop lacks.
  const edge = join(dir, "edge.png");
  spawnSync("magick", ["-size", "1100x705", "xc:#eeeeee", "-fill", "black", "-draw", "rectangle 0,600 99,704", edge]);
  const centred = join(dir, "centred.png");
  await realTools.still({ file: edge, caption: "" }, centred, { width: 400, crop: { x: 0, y: 500, width: 300, height: 205 }, canvas: { width: 400, height: 300, centre: { x: 0, y: 600, width: 100, height: 105 } } });
  const pixel = (x: number, y: number) => spawnSync("magick", [centred, "-format", `%[pixel:p{${x},${y}}]`, "info:"], { encoding: "utf8" }).stdout;
  assert.match(pixel(200, 150), /black|gray\(0\)|srgb\(0,0,0\)/);
  assert.doesNotMatch(pixel(20, 150), /black|gray\(0\)|srgb\(0,0,0\)/);
});

test("a hand-drawn arrow runs from its start to its end, bowed up a little, its head two strokes back from the tip, the same every time", () => {
  const { shaft, head } = arrowPoints([100, 200], [300, 200]);
  assert.deepEqual(arrowPoints([100, 200], [300, 200]), { shaft, head });
  assert.deepEqual(shaft[0], [100, 200]);
  assert.deepEqual(shaft.at(-1), [300, 200]);
  const top = Math.min(...shaft.map(([, y]) => y));
  assert.ok(top < 190 && top > 160, `bowed up a little (${top})`);
  assert.ok(shaft.every(([x], i) => i === 0 || x > shaft[i - 1][0]), "always moving on towards the tip");
  assert.equal(head.length, 3);
  assert.deepEqual(head[1], [300, 200], "the head's strokes meet at the tip");
  for (const [x] of [head[0], head[2]]) assert.ok(x < 300 && x > 260, `a stroke back from the tip (${x})`);
  assert.ok(head[0][1] < 200 !== head[2][1] < 200, "one stroke on each side");
});

test("a board: panels cropped and placed on a canvas of the first panel's background, then arrows, labels and the header", { skip: !hasMagick && "no ImageMagick (macOS shell)" }, () => {
  const env = { EARFUL_JOURNEY_MONO_FONT: process.env.EARFUL_JOURNEY_MONO_FONT, EARFUL_JOURNEY_MONO_BOLD_FONT: process.env.EARFUL_JOURNEY_MONO_BOLD_FONT, EARFUL_JOURNEY_HAND_FONT: process.env.EARFUL_JOURNEY_HAND_FONT };
  process.env.EARFUL_JOURNEY_MONO_FONT = "/fonts/regular.ttf";
  process.env.EARFUL_JOURNEY_MONO_BOLD_FONT = "/fonts/bold.ttf";
  process.env.EARFUL_JOURNEY_HAND_FONT = "/fonts/hand.ttf";
  try {
    const dir = makeTree({});
    const [a, b] = [join(dir, "a.png"), join(dir, "b.png")];
    spawnSync("magick", ["-size", "1100x705", "xc:#17191c", a]);
    spawnSync("magick", ["-size", "1100x705", "xc:#ffffff", b]);
    const board = {
      width: 600, height: 375,
      panels: [{ step: "a", crop: { x: 10, y: 20, width: 100, height: 50 }, at: [40, 200] as [number, number] }, { step: "b", crop: { x: 0, y: 0, width: 80, height: 50 }, at: [400, 200] as [number, number] }],
      arrows: [{ from: [160, 225] as [number, number], to: [360, 225] as [number, number], label: "go on", size: 30 }],
    };
    const header = { height: 0, x: 40, lines: [{ text: "name", size: 40, colour: "#ffffff", bold: true, y: 10 }] };
    const args = boardArgs([{ file: a, caption: "" }, { file: b, caption: "" }], { width: 600, board, header });
    assert.deepEqual(args.slice(0, 3), ["-size", "600x375", "xc:#17191c"]);
    const panels = args.flatMap((x, i) => (x === "-composite" ? [args.slice(i - 9, i)] : []));
    assert.deepEqual(panels, [
      ["(", a, "+repage", "-crop", "100x50+10+20", "+repage", ")", "-geometry", "+40+200"],
      ["(", b, "+repage", "-crop", "80x50+0+0", "+repage", ")", "-geometry", "+400+200"],
    ]);
    const draws = args.flatMap((x, i) => (x === "-draw" ? [i] : []));
    assert.equal(draws.length, 2, "the shaft and the head");
    assert.ok(draws[0] > args.lastIndexOf("-composite"), "drawn over the panels");
    assert.equal(args[args.lastIndexOf("-stroke", draws[0])  + 1], "#e0312b", "in the ring's red");
    assert.match(args[draws[0] + 1], /^stroke-linecap round stroke-linejoin round polyline 160,225 /);
    const annotations = args.flatMap((x, i) => (x === "-annotate" ? [[args[i - 5], args[i + 2]]] : []));
    assert.deepEqual(annotations, [["/fonts/hand.ttf", "go on"], ["/fonts/bold.ttf", "name"]]);
    assert.throws(() => boardArgs([{ file: a, caption: "" }], { width: 600, board }), /a board of 2 panels needs 2 screenshots, not 1/);
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a real board is a static PNG of its width, the same bytes each time, compared like a still", { skip: (needsGifTools || !process.env.EARFUL_JOURNEY_HAND_FONT) && "no ImageMagick or journey fonts (dev shell)" }, async () => {
  const dir = makeTree({});
  const img = (name: string, colour: string) => {
    const f = join(dir, name);
    spawnSync("magick", ["-size", "1100x705", `xc:${colour}`, f]);
    return f;
  };
  const [dark, light] = [img("d.png", "#17191c"), img("l.png", "#eeeeee")];
  const board = {
    width: 600, height: 375,
    panels: [{ step: "a", crop: { x: 0, y: 0, width: 100, height: 50 }, at: [40, 200] as [number, number] }, { step: "b", crop: { x: 0, y: 0, width: 100, height: 50 }, at: [460, 200] as [number, number] }],
    arrows: [{ from: [160, 225] as [number, number], to: [440, 225] as [number, number], label: "go on", size: 30 }],
  };
  const make = async (name: string, frames: string[]) => {
    const out = join(dir, name);
    await realTools.board(frames.map((file) => ({ file, caption: "" })), out, { width: 480, board });
    return out;
  };
  const one = await make("one.png", [dark, light]);
  assert.equal(spawnSync("magick", ["identify", "-format", "%W %H", one], { encoding: "utf8" }).stdout, "480 300");
  assert.ok(!readFileSync(one).includes("acTL"), "static");
  assert.ok(readFileSync(one).equals(readFileSync(await make("again.png", [dark, light]))), "the same bytes each time");
  assert.equal(pictureDifference("board", one, await make("again2.png", [dark, light])), null);
  assert.match(pictureDifference("board", one, await make("other.png", [light, light])) ?? "", /differs/);
  const pixel = (x: number, y: number) => spawnSync("magick", [one, "-format", `%[pixel:p{${x},${y}}]`, "info:"], { encoding: "utf8" }).stdout;
  // The second panel (light) where it is placed, scaled with the board; the background is the first panel's.
  assert.match(pixel(400, 180), /srgb\(238,238,238\)|gray\(93/);
  assert.match(pixel(10, 10), /srgb\(23,25,28\)/);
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
    apng: fake.apng,
    still: fake.still,
    board: fake.board,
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
