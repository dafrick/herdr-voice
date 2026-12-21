// Writes a project's storyboards from the journey graphs and the screenshots of a run (design 2g), and compares the
// demo GIF with the committed one frame by frame (storyboards-as-artifacts design 7). Output is deterministic: no
// timestamps, sorted keys and lists, and a screenshot within the tolerance of the one already there is kept as it is.
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type { Graph } from "./graph.ts";
import { files, renderIndex, renderStoryboard } from "./storyboard.ts";
import type { RunInfo } from "./storyboard.ts";

/** How far two screenshots of the same step may differ and still count as the same. */
export const tolerance = {
  /** Per channel, the difference (in percent of 255) up to which two pixels count as equal: anti-aliasing noise. */
  fuzzPercent: 4,
  /** The share of pixels that may differ beyond that: about 75 of a 1100 x 705 shot, less than one changed word. */
  maxDifferentPixels: 0.0001,
};

/** One frame of a path's GIF. */
export interface Frame {
  file: string;
  caption: string;
  /** How long it shows, in ms (default 1000). */
  hold?: number;
}

/** How the demo GIF differs from a storyboard GIF: each frame's own time, a crop of the window, a width. */
export interface GifLook {
  width: number;
  crop?: { x: number; y: number; width: number; height: number };
}

/** The demo GIF's look: README width. */
export const demoWidth = 800;

export interface Tools {
  /** True when two PNG files show the same picture within `tolerance`. */
  similar(a: string, b: string): boolean;
  /**
   * Writes an animated GIF of the frames, about one second each, each with its caption below it (the step's number
   * and title, so what the person does shows even when the screen looks the same after it). With `look` (the demo
   * GIF), each frame shows for its `hold`, cropped and scaled as it says. Several run at once (`gifWorkers`).
   */
  gif(frames: Frame[], out: string, look?: GifLook): Promise<void>;
}

/** How many GIFs are made at once: one per core, at most eight (each runs ImageMagick, then ffmpeg). */
export const gifWorkers = () => Math.max(1, Math.min(8, availableParallelism()));

/**
 * Runs `jobs` with at most `limit` at once and returns their results in order. After one fails no other starts; the
 * running ones finish (so each cleans up after itself), then the first error is thrown.
 */
export async function inPool<T>(jobs: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(jobs.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (failure === null && next < jobs.length) {
      const i = next++;
      try {
        results[i] = await jobs[i]();
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), jobs.length) }, worker));
  if (failure !== null) throw (failure as { error: unknown }).error;
  return results;
}

function tool(cmd: string, args: string[]): { status: number; output: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.error) throw new Error(`${cmd} could not run (${r.error.message}); run journeys in the dev shell (nix develop)`);
  return { status: r.status ?? 1, output: `${r.stdout}${r.stderr}` };
}

/**
 * `tool`, without blocking: so several GIFs' ImageMagick and ffmpeg run at once. Each on one thread
 * (MAGICK_THREAD_LIMIT here, `-threads 1 -filter_threads 1` in ffmpeg's arguments), so the pool's bound is how many
 * run at once, not that many times the cores.
 */
function toolAsync(cmd: string, args: string[]): Promise<{ status: number; output: string }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, MAGICK_THREAD_LIMIT: "1" };
    execFile(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env }, (error, stdout, stderr) => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") reject(new Error(`${cmd} could not run (${error!.message}); run journeys in the dev shell (nix develop)`));
      else resolve({ status: error ? (typeof code === "number" ? code : 1) : 0, output: `${stdout}${stderr}` });
    });
  });
}

type Pixels = { width: number; height: number; data: Buffer };

/**
 * Decoded pictures by the SHA-256 of the file's bytes: a run compares many twice, and hashing a screenshot costs about
 * a millisecond where decoding one costs fifty. Keyed on the content, a file rewritten in place is never served stale.
 * The least recently used go first once they hold more than `decodeCache.limitBytes` (a screenshot decodes to about
 * 2.5 MB).
 */
const decoded = new Map<string, Pixels>();
let decodedHeld = 0;
export const decodeCache = {
  limitBytes: 128 * 1024 * 1024,
  /** The bytes of pixels it holds, and how many pictures. */
  held: () => ({ bytes: decodedHeld, pictures: decoded.size }),
};

/** The pixels of a picture as 8-bit RGB, decoded by ImageMagick in one call (a binary PPM: its header has the size). */
function rgb(file: string): Pixels {
  const key = createHash("sha256").update(readFileSync(file)).digest("hex");
  const hit = decoded.get(key);
  if (hit) {
    decoded.delete(key);
    decoded.set(key, hit);
    return hit;
  }
  const r = spawnSync("magick", [file, "-alpha", "off", "-depth", "8", "ppm:-"], { maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`magick could not read ${file}: ${r.error?.message ?? r.stderr}`);
  // P6, whitespace, width, whitespace, height, whitespace, 255, one whitespace, then the pixels.
  const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(r.stdout.subarray(0, 64).toString("latin1"));
  if (!header) throw new Error(`magick gave no 8-bit PPM for ${file}`);
  const pixels = { width: Number(header[1]), height: Number(header[2]), data: r.stdout.subarray(header[0].length) };
  if (pixels.data.length !== pixels.width * pixels.height * 3) throw new Error(`magick gave a short PPM for ${file}`);
  decoded.set(key, pixels);
  decodedHeld += pixels.data.length;
  for (const [k, p] of decoded) {
    if (decodedHeld <= decodeCache.limitBytes || k === key) break;
    decoded.delete(k);
    decodedHeld -= p.data.length;
  }
  return pixels;
}

/** How two pictures differ: pixels beyond the tolerance, of how many, and the box around them (inclusive). */
export interface PixelDifference {
  different: number;
  total: number;
  box: { x0: number; y0: number; x1: number; y1: number } | null;
}

/**
 * How many pixels differ between two pictures of the same size by more than `fuzzPercent` in any channel, or null
 * when their sizes differ. Counted here rather than with `magick compare -metric AE`, whose count averages channels.
 */
export function differentPixels(a: string, b: string, fuzzPercent = tolerance.fuzzPercent): PixelDifference | null {
  const pa = rgb(a);
  const pb = rgb(b);
  if (pa.width !== pb.width || pa.height !== pb.height) return null;
  const limit = (fuzzPercent / 100) * 255;
  let n = 0;
  let box: PixelDifference["box"] = null;
  for (let i = 0; i < pa.data.length; i += 3) {
    if (Math.abs(pa.data[i] - pb.data[i]) > limit || Math.abs(pa.data[i + 1] - pb.data[i + 1]) > limit || Math.abs(pa.data[i + 2] - pb.data[i + 2]) > limit) {
      n++;
      const x = (i / 3) % pa.width;
      const y = Math.floor(i / 3 / pa.width);
      box = box ? { x0: Math.min(box.x0, x), y0: Math.min(box.y0, y), x1: Math.max(box.x1, x), y1: Math.max(box.y1, y) } : { x0: x, y0: y, x1: x, y1: y };
    }
  }
  return { different: n, total: pa.width * pa.height, box };
}

/** The real tools: ImageMagick to decode and compare, ffmpeg to animate (both from the dev shell). */
export const realTools: Tools = {
  similar(a, b) {
    const d = differentPixels(a, b);
    return d !== null && d.different <= tolerance.maxDifferentPixels * d.total;
  },
  gif(frames, out, look) {
    return writeGif(frames, out, look);
  },
};

/**
 * The GIF of `Tools.gif`. Its captioned frames are 24-bit BMP3: ffmpeg reads the same pixels as from a 24-bit PNG
 * (`frameFormat` "png24", only for the test that checks the two give the same GIF), and nothing spends time
 * compressing a file read once. 24-bit always: a frame of few colours would otherwise become a palette one, which
 * ffmpeg scales otherwise, and a GIF mixing the two kinds came out wrong.
 */
export async function writeGif(frames: Frame[], out: string, look?: GifLook, frameFormat: "bmp3" | "png24" = "bmp3"): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "journey-gif-"));
  try {
    // The caption band, in the dev shell's pinned font (nix/shell.nix), so every machine draws it the same.
    const font = process.env.EARFUL_JOURNEY_FONT;
    if (!font) throw new Error("EARFUL_JOURNEY_FONT is not set; run journeys in the dev shell (nix develop)");
    const files: string[] = [];
    for (const [i, f] of frames.entries()) {
      const file = join(dir, `frame-${i}.${frameFormat === "png24" ? "png" : "bmp"}`);
      const crop = look?.crop ? ["-crop", `${look.crop.width}x${look.crop.height}+${look.crop.x}+${look.crop.y}`, "+repage"] : [];
      const r = await toolAsync("magick", [f.file, ...crop, "-background", "#1f2328", "-fill", "#ffffff", "-font", font, "-pointsize", "17", "-gravity", "south",
        "-splice", "0x40", "-annotate", "+0+11", f.caption, "-alpha", "off", "-type", "TrueColor", `${frameFormat}:${file}`]);
      if (r.status !== 0) throw new Error(`magick could not caption ${f.file}: ${r.output}`);
      files.push(file);
    }
    // The concat demuxer ignores the last duration, so the last frame is listed twice.
    const seconds = [...frames, frames[frames.length - 1]].map((f) => (f.hold ?? 1000) / 1000);
    // A frame's time counts in 1/25 s unless its file is read at 100 frames a second (GIF delays are in 1/100 s).
    const rate = look ? "option framerate 100\n" : "";
    const list = [...files, files[files.length - 1]].map((f, i) => `file '${f.replace(/'/g, "'\\''")}'\n${rate}duration ${seconds[i]}\n`).join("");
    writeFileSync(join(dir, "frames.txt"), list);
    // Storyboard GIFs: one frame a second. The demo GIF keeps each frame's own time (passthrough).
    const timing = look ? "" : "fps=1,";
    const filter = `${timing}scale=${look?.width ?? 880}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none`;
    // Into a name of its own beside `out`, renamed only once whole: a failed ffmpeg leaves a truncated file, which a
    // later run would keep. The name ends in .gif, so ffmpeg still picks the GIF muxer.
    const partial = join(dirname(out), `.${basename(out)}.${process.pid}-${basename(dir)}.gif`);
    try {
      const r = await toolAsync("ffmpeg", ["-v", "error", "-y", "-filter_threads", "1", "-f", "concat", "-safe", "0", "-i", join(dir, "frames.txt"), "-vf", filter,
        ...(look ? ["-fps_mode", "passthrough"] : []), "-threads", "1", "-loop", "0", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-map_metadata", "-1", partial]);
      if (r.status !== 0) throw new Error(`ffmpeg failed to write ${out}: ${r.output}`);
      renameSync(partial, out);
    } finally {
      rmSync(partial, { force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** JSON with a newline at the end: the graph file. */
export function graphJson(g: Graph): string {
  return `${JSON.stringify(g, null, 2)}\n`;
}

function listFiles(dir: string, rel = ""): string[] {
  if (!existsSync(join(dir, rel))) return [];
  return readdirSync(join(dir, rel), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => (e.isDirectory() ? listFiles(dir, join(rel, e.name)) : [join(rel, e.name)]));
}

function writeIfChanged(file: string, text: string, changed: string[], rel: string): boolean {
  if (existsSync(file) && readFileSync(file, "utf8") === text) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  changed.push(rel);
  return true;
}

/** A module's demo GIF: where it goes, and the demo journey's frames, or null when the module has none. */
export interface Demo {
  /** Where the run writes the demo GIF (run.ts compares it with the committed docs/demo.gif). */
  out: string;
  journey: { name: string; look: GifLook; frames: DemoFrame[] } | null;
}

/** One frame of the demo: a step's screenshot (`shot` is its id) or a frame inside it (`<step>.<n>`). */
export interface DemoFrame {
  shot: string;
  caption: string;
  hold?: number;
}

/** Copies a screenshot into `outDir` unless the one there is within tolerance; true when it copied. */
function keepShot(src: string, outDir: string, rel: string, changed: string[], tools: Tools): boolean {
  const dest = join(outDir, rel);
  if (existsSync(dest) && tools.similar(src, dest)) return false;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  changed.push(rel);
  return true;
}

/**
 * Writes the journeys' graphs, storyboards, screenshots, GIFs and the index into `outDir`, and removes every other
 * file there. `shots` maps each journey to the screenshot file of each of its steps (and, for the demo journey, of
 * each frame inside a step, as `<step>.<n>`). With `demo`, also writes the demo GIF, or removes it when the module
 * has no demo journey. Returns the files it wrote or removed, relative to `outDir`.
 */
export async function writeJourneys(
  outDir: string, title: string, graphs: Graph[], shots: Map<string, Map<string, string>>, tools: Tools = realTools, demo?: Demo,
  run?: RunInfo, workers = gifWorkers(),
): Promise<string[]> {
  const changed: string[] = [];
  // The paths' GIFs, made once every screenshot is in place, `workers` at a time.
  const gifs: (() => Promise<void>)[] = [];
  const expected = new Set<string>([files.index]);
  for (const g of graphs) {
    const graphChanged = writeIfChanged(join(outDir, files.graph(g.journey)), graphJson(g), changed, files.graph(g.journey));
    expected.add(files.graph(g.journey));
    writeIfChanged(join(outDir, files.storyboard(g.journey)), renderStoryboard(g, run), changed, files.storyboard(g.journey));
    expected.add(files.storyboard(g.journey));

    const newShots = new Set<string>();
    for (const n of g.nodes) {
      const rel = files.shot(g.journey, n.id);
      expected.add(rel);
      const src = shots.get(g.journey)?.get(n.id);
      if (!src) throw new Error(`journey ${g.journey}: no screenshot for step "${n.id}"`);
      if (keepShot(src, outDir, rel, changed, tools)) newShots.add(n.id);
    }
    for (const p of g.paths) {
      const rel = files.gif(g.journey, p.slug);
      expected.add(rel);
      const out = join(outDir, rel);
      if (existsSync(out) && !graphChanged && !p.steps.some((s) => newShots.has(s))) continue;
      const title = (id: string) => g.nodes.find((n) => n.id === id)?.title ?? id;
      const frames = p.steps.map((s, i) => ({ file: join(outDir, files.shot(g.journey, s)), caption: `${i + 1}/${p.steps.length} · ${title(s)}` }));
      gifs.push(() => tools.gif(frames, out));
      changed.push(rel);
    }
  }
  await inPool(gifs, workers);
  writeIfChanged(join(outDir, files.index), renderIndex(title, graphs, run), changed, files.index);
  if (demo) await writeDemo(outDir, demo, shots, expected, changed, tools);

  for (const rel of listFiles(outDir)) {
    if (expected.has(rel)) continue;
    rmSync(join(outDir, rel));
    changed.push(rel);
  }
  removeEmptyDirs(outDir);
  return changed.sort();
}

/**
 * The demo GIF: frames inside steps are kept like step screenshots, then the GIF is made from the kept files and
 * written only when its bytes differ, so a rerun within tolerance changes nothing.
 */
async function writeDemo(outDir: string, demo: Demo, shots: Map<string, Map<string, string>>, expected: Set<string>, changed: string[], tools: Tools): Promise<void> {
  const shown = relative(outDir, demo.out);
  if (!shown.startsWith("..")) expected.add(shown);
  if (!demo.journey) {
    if (existsSync(demo.out)) {
      rmSync(demo.out);
      changed.push(shown);
    }
    return;
  }
  const { name, look } = demo.journey;
  const frames: Frame[] = demo.journey.frames.map((f) => {
    const [step, n] = f.shot.split(".");
    const rel = n === undefined ? files.shot(name, step) : files.frame(name, step, Number(n));
    if (n !== undefined) {
      const src = shots.get(name)?.get(f.shot);
      if (!src) throw new Error(`journey ${name}: no screenshot for frame ${n} of step "${step}"`);
      keepShot(src, outDir, rel, changed, tools);
      expected.add(rel);
    }
    return { file: join(outDir, rel), caption: f.caption, ...(f.hold === undefined ? {} : { hold: f.hold }) };
  });
  // Made in a folder of its own, so a failure leaves nothing next to the committed GIF.
  const tmp = mkdtempSync(join(tmpdir(), "journey-demo-"));
  try {
    const next = join(tmp, "demo.gif");
    await tools.gif(frames, next, look);
    if (existsSync(demo.out) && readFileSync(demo.out).equals(readFileSync(next))) return;
    mkdirSync(dirname(demo.out), { recursive: true });
    copyFileSync(next, demo.out);
    changed.push(shown);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function removeEmptyDirs(dir: string): void {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const sub = join(dir, e.name);
    removeEmptyDirs(sub);
    if (readdirSync(sub).length === 0) rmdirSync(sub);
  }
}

/**
 * Steps that several paths share must look the same on each: the storyboard shows one screenshot for them (from the
 * first path by name), so a difference on another path would go unseen. Returns one message per step that differs.
 */
export interface SharedStepDifference {
  step: string;
  /** The path whose screenshot the storyboard shows, and its shot. */
  firstPath: string;
  first: string;
  /** The path whose shot differs, and that shot. */
  path: string;
  shot: string;
  message: string;
}

export function sharedStepDifferences(g: Graph, shotsByPath: Map<string, Map<string, string>>, tools: Tools = realTools): SharedStepDifference[] {
  const out: SharedStepDifference[] = [];
  for (const n of g.nodes) {
    const paths = g.paths.filter((p) => p.steps.includes(n.id));
    const first = paths[0];
    const firstShot = first && shotsByPath.get(first.name)?.get(n.id);
    if (!firstShot) continue;
    for (const p of paths.slice(1)) {
      const shot = shotsByPath.get(p.name)?.get(n.id);
      if (shot && !tools.similar(firstShot, shot)) {
        out.push({
          step: n.id, firstPath: first.name, first: firstShot, path: p.name, shot,
          message: `step "${n.id}" looks different in path "${p.name}" than in "${first.name}"`,
        });
      }
    }
  }
  return out;
}

/**
 * Explains a screenshot difference for the log: saves both shots and a diff image (changed pixels in red) into
 * `dir` as `<name>-a.png`, `<name>-b.png` and `<name>-diff.png`, and says how many pixels differ and where.
 */
export function explainDifference(a: string, b: string, dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const [fa, fb, fd] = ["a", "b", "diff"].map((k) => join(dir, `${name}-${k}.png`));
  copyFileSync(a, fa);
  copyFileSync(b, fb);
  // compare exits 1 when the pictures differ, which is the case here.
  spawnSync("magick", ["compare", "-fuzz", `${tolerance.fuzzPercent}%`, "-highlight-color", "red", "-lowlight-color", "white", fa, fb, fd]);
  const d = differentPixels(a, b);
  const what = d === null
    ? "the screenshots have different sizes"
    : `${d.different} of ${d.total} pixels differ${d.box ? ` within x ${d.box.x0}-${d.box.x1}, y ${d.box.y0}-${d.box.y1} (of 1100 x ${Math.round(d.total / 1100)})` : ""}`;
  return `${what}; saved ${fa}, ${fb} and ${fd}`;
}

/** A GIF's frames, coalesced into full pictures in `dir`, and each frame's time in 1/100 s. */
function gifFrames(file: string, dir: string): { files: string[]; delays: number[] } {
  const delays = tool("magick", ["identify", "-format", "%T\n", file]);
  if (delays.status !== 0) throw new Error(`magick could not read ${file}: ${delays.output}`);
  mkdirSync(dir, { recursive: true });
  const r = tool("magick", [file, "-coalesce", join(dir, "frame-%04d.png")]);
  if (r.status !== 0) throw new Error(`magick could not split ${file}: ${r.output}`);
  return { files: readdirSync(dir).filter((f) => f.endsWith(".png")).sort().map((f) => join(dir, f)), delays: delays.output.trim().split("\n").map(Number) };
}

/**
 * How a fresh demo GIF differs from the committed one, or null when it does not: the frame count and each frame's
 * time must be equal, and each frame the same picture within `tolerance` (GIF palettes may round colours apart).
 */
export function gifDifference(committed: string, fresh: string, tools: Pick<Tools, "similar"> = realTools): string | null {
  const dir = mkdtempSync(join(tmpdir(), "journey-gif-compare-"));
  try {
    const a = gifFrames(committed, join(dir, "a"));
    const b = gifFrames(fresh, join(dir, "b"));
    if (a.files.length !== b.files.length) return `it had ${a.files.length} frames, now ${b.files.length}`;
    for (let i = 0; i < a.files.length; i++) {
      if (a.delays[i] !== b.delays[i]) return `frame ${i + 1} shows for ${a.delays[i] * 10} ms, now ${b.delays[i] * 10} ms`;
      if (!tools.similar(a.files[i], b.files[i])) return `frame ${i + 1} differs beyond the screenshot tolerance`;
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
