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
import type { Board, Header, Picture, Rect } from "../journey.ts";

/** How far two screenshots of the same step may differ and still count as the same. */
export const tolerance = {
  /** Per channel, the difference (in percent of 255) up to which two pixels count as equal: anti-aliasing noise. */
  fuzzPercent: 4,
  /** The share of pixels that may differ beyond that: about 75 of a 1100 x 705 shot, less than one changed word. */
  maxDifferentPixels: 0.0001,
};

/** One frame of a path's GIF, or of a picture. */
export interface Frame {
  file: string;
  caption: string;
  /** How long it shows, in ms (default 1000). */
  hold?: number;
  /** Pictures: a mouse pointer drawn there, in screenshot pixels. */
  pointer?: [number, number];
}

/**
 * How a picture differs from a storyboard GIF: each frame's own time, a crop of the window, a width, a drawn ring,
 * and how large to draw a pointer (`scale`, the journey's zoom).
 */
export interface GifLook {
  width: number;
  crop?: Rect;
  canvas?: { width: number; height: number; centre: Rect };
  ring?: Rect;
  scale?: number;
  header?: Header;
  board?: Board;
}

/** A GIF picture's default width: README width. */
export const demoWidth = 800;

export interface Tools {
  /** True when two PNG files show the same picture within `tolerance`. */
  similar(a: string, b: string): boolean;
  /**
   * Writes an animated GIF of the frames, about one second each, each with its caption below it (the step's number
   * and title, so what the person does shows even when the screen looks the same after it). With `look` (the demo
   * GIF), each frame shows for its `hold`, cropped and scaled as it says; a look with a header has no captions.
   * Several run at once (`gifWorkers`).
   */
  gif(frames: Frame[], out: string, look?: GifLook): Promise<void>;
  /** Writes an animated PNG of the frames, each for its `hold`, cropped and scaled as `look` says, without captions. */
  apng(frames: Frame[], out: string, look: GifLook): Promise<void>;
  /** Writes one frame as a PNG, cropped and scaled as `look` says, with its ring. */
  still(frame: Frame, out: string, look: GifLook): Promise<void>;
  /** Writes a board (`look.board`) as a PNG, from one frame per panel, in order. */
  board(frames: Frame[], out: string, look: GifLook): Promise<void>;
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
  apng(frames, out, look) {
    return writeApng(frames, out, look);
  },
  still(frame, out, look) {
    return writeStill(frame, out, look);
  },
  board(frames, out, look) {
    return writeBoard(frames, out, look);
  },
};

/**
 * A ring around `r`, as if drawn by hand with a red pen: a wobbly ellipse a little larger than `r` that starts at
 * the upper left and runs on past where it began. Fixed numbers, so every run draws the same pixels.
 */
export function ringPoints(r: Rect, steps = 72): [number, number][] {
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const pad = Math.max(10, Math.min(r.width, r.height) * 0.35);
  // Wide enough that the box's corners are inside, even where the pen wobbles in (by at most 7 %).
  const across = r.width / 2 + Math.max(pad, r.width * 0.12);
  const a = r.width / 2 / across;
  const rx = across / 0.93;
  const ry = (r.height / 2 / Math.sqrt(1 - a * a) + pad) / 0.93;
  const start = -2.4;
  const sweep = 2 * Math.PI + 0.55;
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    const a = start + t * sweep;
    // A pen that wobbles a little, and opens outwards as it comes round again.
    const k = 1 + 0.035 * Math.sin(3 * a + 1) + 0.02 * Math.sin(7 * a + 2) + 0.09 * t;
    return [Math.round((cx + rx * k * Math.cos(a)) * 10) / 10, Math.round((cy + ry * k * Math.sin(a) + 3 * t) * 10) / 10];
  });
}

/** A mouse pointer's arrow, its tip at the origin, 20 pixels tall at scale 1. */
const arrow: [number, number][] = [[0, 0], [0, 17], [4.2, 13.2], [7, 19.6], [9.8, 18.4], [7.1, 12.2], [12.6, 12.2]];

/** A font the dev shell pins (nix/shell.nix), by the variable that names its file. */
function pinnedFont(name: string): string {
  const font = process.env[name];
  if (!font) throw new Error(`${name} is not set; run journeys in the dev shell (nix develop)`);
  return font;
}

/** The header's fonts: the dev shell's pinned monospace font, regular and bold. */
function headerFont(bold: boolean | undefined): string {
  return pinnedFont(bold ? "EARFUL_JOURNEY_MONO_BOLD_FONT" : "EARFUL_JOURNEY_MONO_FONT");
}

/** The ring's and the arrows' red pen. */
const pen = "#e0312b";

/** The colour of a picture's pixel, as `#rrggbb`. */
function pixelColour(file: string, x: number, y: number): string {
  const p = rgb(file);
  const at = (y * p.width + x) * 3;
  return `#${[...p.data.subarray(at, at + 3)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

const tenth = (v: number) => Math.round(v * 10) / 10;

/**
 * An arrow as if drawn by hand: a shaft from `from` to `to`, bowed to the left of its way (up, for one drawn left to
 * right) by a tenth of its length and wobbling a little, and a head of two strokes back from the tip. Fixed numbers,
 * so every run draws the same pixels.
 */
export function arrowPoints(from: [number, number], to: [number, number], steps = 32): { shaft: [number, number][]; head: [number, number][] } {
  const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
  const length = Math.hypot(dx, dy);
  // The unit normal to the left of the way, and the quadratic curve's control point, twice the bow out.
  const [nx, ny] = [dy / length, -dx / length];
  const bow = length * 0.1;
  const control = [(from[0] + to[0]) / 2 + nx * 2 * bow, (from[1] + to[1]) / 2 + ny * 2 * bow];
  const shaft = Array.from({ length: steps + 1 }, (_, i): [number, number] => {
    const t = i / steps;
    const wobble = length * 0.012 * Math.sin(9 * t + 1) * Math.sin(Math.PI * t);
    const x = (1 - t) ** 2 * from[0] + 2 * t * (1 - t) * control[0] + t ** 2 * to[0] + nx * wobble;
    const y = (1 - t) ** 2 * from[1] + 2 * t * (1 - t) * control[1] + t ** 2 * to[1] + ny * wobble;
    return [tenth(x), tenth(y)];
  });
  // Back along the curve's way at the tip, turned 27 degrees either side.
  const [bx, by] = [control[0] - to[0], control[1] - to[1]];
  const back = Math.hypot(bx, by);
  const size = Math.min(26, Math.max(14, length * 0.11));
  const stroke = (turn: number): [number, number] => {
    const [c, s] = [Math.cos(turn), Math.sin(turn)];
    return [tenth(to[0] + (size * (bx * c - by * s)) / back), tenth(to[1] + (size * (bx * s + by * c)) / back)];
  };
  return { shaft, head: [stroke(0.47), [to[0], to[1]], stroke(-0.47)] };
}

/**
 * The ImageMagick arguments that draw a board (`look.board`) from one frame per panel: the canvas in the first
 * panel's background, each panel cropped and placed, the arrows over them, their labels, then the header's lines.
 */
export function boardArgs(frames: Frame[], look: GifLook): string[] {
  const board = look.board;
  if (!board) throw new Error("boardArgs needs a look with a board");
  const n = board.panels.length;
  if (frames.length !== n) throw new Error(`a board of ${n} panels needs ${n} screenshots, not ${frames.length}`);
  const first = board.panels[0].crop;
  const args = ["-size", `${board.width}x${board.height}`, `xc:${pixelColour(frames[0].file, first.x, first.y)}`];
  board.panels.forEach(({ crop, at }, i) => {
    args.push("(", frames[i].file, "+repage", "-crop", `${crop.width}x${crop.height}+${crop.x}+${crop.y}`, "+repage", ")", "-geometry", `+${at[0]}+${at[1]}`, "-composite");
  });
  const width = tenth(board.width / 180);
  const line = (pts: [number, number][]) => `stroke-linecap round stroke-linejoin round polyline ${pts.map(([x, y]) => `${x},${y}`).join(" ")}`;
  const sign = (v: number) => (v < 0 ? `${v}` : `+${v}`);
  for (const arrow of board.arrows) {
    const { shaft, head } = arrowPoints(arrow.from, arrow.to);
    args.push("-fill", "none", "-stroke", pen, "-strokewidth", String(width), "-draw", line(shaft), "-draw", line(head));
  }
  for (const arrow of board.arrows) {
    // Centred above the shaft's highest point, tilted a little as a hand writes.
    const { shaft } = arrowPoints(arrow.from, arrow.to);
    const top = Math.min(...shaft.map(([, y]) => y));
    const x = Math.round((arrow.from[0] + arrow.to[0]) / 2 - board.width / 2);
    const y = Math.round(top - width * 2 - arrow.size * 0.5 - board.height / 2);
    args.push("-stroke", "none", "-fill", pen, "-font", pinnedFont("EARFUL_JOURNEY_HAND_FONT"), "-pointsize", String(arrow.size), "-gravity", "center",
      "-annotate", `-3x-3${sign(x)}${sign(y)}`, arrow.label);
  }
  if (look.header) {
    args.push("-stroke", "none", "-gravity", "northwest");
    for (const l of look.header.lines) {
      args.push("-font", headerFont(l.bold), "-pointsize", String(l.size), "-fill", l.colour, "-annotate", `+${look.header.x}+${l.y}`, l.text);
    }
  }
  return args;
}

/**
 * The ImageMagick arguments that crop a frame, put it on its canvas, draw its pointer and the look's ring (both
 * given in screenshot pixels, so they move with the crop, and may reach onto the canvas), then add the look's header
 * above; the frame's file comes first.
 */
export function drawArgs(f: Frame, look?: GifLook): string[] {
  if (look?.header && !look.canvas) throw new Error("a picture's header needs a canvas");
  const k = ((look?.scale ?? 1) * 1100) / 1400;
  const args: string[] = [f.file];
  // Where the screenshot's origin lands in the picture.
  let [ox, oy] = [0, 0];
  if (look?.crop) {
    args.push("+repage", "-crop", `${look.crop.width}x${look.crop.height}+${look.crop.x}+${look.crop.y}`, "+repage");
    [ox, oy] = [-look.crop.x, -look.crop.y];
  }
  if (look?.canvas) {
    const colour = pixelColour(f.file, look.crop?.x ?? 0, look.crop?.y ?? 0);
    const { width, centre } = look.canvas;
    const height = look.canvas.height - (look.header?.height ?? 0);
    const sign = (v: number) => (v < 0 ? `${v}` : `+${v}`);
    const dx = Math.round(centre.x + centre.width / 2 - width / 2) + ox;
    const dy = Math.round(centre.y + centre.height / 2 - height / 2) + oy;
    args.push("-background", colour, "-extent", `${width}x${height}${sign(dx)}${sign(dy)}`, "+repage");
    [ox, oy] = [ox - dx, oy - dy];
  }
  const xy = (x: number, y: number) => `${Math.round((x + ox) * 10) / 10},${Math.round((y + oy) * 10) / 10}`;
  if (look?.ring) {
    const pts = ringPoints(look.ring).map(([x, y]) => xy(x, y)).join(" ");
    args.push("-fill", "none", "-stroke", pen, "-strokewidth", String(Math.round(4 * k * 10) / 10),
      "-draw", `stroke-linecap round stroke-linejoin round polyline ${pts}`);
  }
  if (f.pointer) {
    const [px, py] = f.pointer;
    const pts = arrow.map(([x, y]) => xy(px + x * k, py + y * k)).join(" ");
    args.push("-fill", "#000000", "-stroke", "#ffffff", "-strokewidth", String(Math.round(1.5 * k * 10) / 10), "-draw", `polygon ${pts}`);
  }
  if (look?.header) {
    // The band in the canvas's background (set above), then each line, its top left at (x, y).
    const { height, x, lines } = look.header;
    args.push("-stroke", "none", "-gravity", "north", "-splice", `0x${height}`, "-gravity", "northwest");
    for (const line of lines) {
      args.push("-font", headerFont(line.bold), "-pointsize", String(line.size), "-fill", line.colour, "-annotate", `+${x}+${line.y}`, line.text);
    }
  }
  return args;
}

/** The arguments that scale a drawn and cropped frame to the look's width, when it differs. */
function resizeArgs(look: GifLook): string[] {
  const natural = look.board?.width ?? look.canvas?.width ?? look.crop?.width ?? 1100;
  return look.width === natural ? [] : ["-filter", "Lanczos", "-resize", `${look.width}x`];
}

/** A still picture: the frame drawn, cropped and scaled, as a 24-bit PNG without timestamps (the same bytes each run). */
export function writeStill(f: Frame, out: string, look: GifLook): Promise<void> {
  return writePng(drawArgs(f, look), out, look);
}

/** A board (`look.board`): drawn from its panels' frames and scaled, as a still is. */
export function writeBoard(frames: Frame[], out: string, look: GifLook): Promise<void> {
  return writePng(boardArgs(frames, look), out, look);
}

/** Writes what `draw` draws, scaled to the look's width, as a 24-bit PNG without timestamps (the same bytes each run). */
async function writePng(draw: string[], out: string, look: GifLook): Promise<void> {
  const partial = join(dirname(out), `.${basename(out)}.${process.pid}.png`);
  try {
    const r = await toolAsync("magick", [...draw, ...resizeArgs(look), "-alpha", "off", "-strip", "-define", "png:exclude-chunks=date,time",
      `png24:${partial}`]);
    if (r.status !== 0) throw new Error(`magick could not write ${out}: ${r.output}`);
    renameSync(partial, out);
  } finally {
    rmSync(partial, { force: true });
  }
}

/**
 * An animated PNG (APNG) of the frames, each drawn, cropped and scaled, for its `hold`; it loops. Its first frame is
 * also the picture a viewer that does not animate shows.
 */
export async function writeApng(frames: Frame[], out: string, look: GifLook): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "journey-apng-"));
  const partial = join(dirname(out), `.${basename(out)}.${process.pid}-${basename(dir)}.png`);
  try {
    const files: string[] = [];
    for (const [i, f] of frames.entries()) {
      const file = join(dir, `frame-${i}.bmp`);
      const r = await toolAsync("magick", [...drawArgs(f, look), ...resizeArgs(look), "-alpha", "off", "-type", "TrueColor", `bmp3:${file}`]);
      if (r.status !== 0) throw new Error(`magick could not draw ${f.file}: ${r.output}`);
      files.push(file);
    }
    // Times count in 1/100 s. The concat demuxer ignores the last duration; the muxer's final_delay gives it.
    const seconds = frames.map((f) => (f.hold ?? 1000) / 1000);
    const list = files.map((f, i) => `file '${f.replace(/'/g, "'\\''")}'\noption framerate 100\nduration ${seconds[i]}\n`).join("");
    writeFileSync(join(dir, "frames.txt"), list);
    const r = await toolAsync("ffmpeg", ["-v", "error", "-y", "-filter_threads", "1", "-f", "concat", "-safe", "0", "-i", join(dir, "frames.txt"),
      "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-threads", "1", "-plays", "0", "-final_delay", String(seconds[seconds.length - 1]),
      "-fflags", "+bitexact", "-flags:v", "+bitexact", "-map_metadata", "-1", "-f", "apng", partial]);
    if (r.status !== 0) throw new Error(`ffmpeg failed to write ${out}: ${r.output}`);
    renameSync(partial, out);
  } finally {
    rmSync(partial, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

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
      // A picture with a header says what it is there instead.
      const caption = look?.header ? [] : ["-background", "#1f2328", "-fill", "#ffffff", "-font", font, "-pointsize", "17", "-gravity", "south",
        "-splice", "0x40", "-annotate", "+0+11", f.caption];
      const r = await toolAsync("magick", [...drawArgs(f, look), ...caption, "-alpha", "off", "-type", "TrueColor", `${frameFormat}:${file}`]);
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

/** A module's pictures (`Picture`): where a run writes them, and how to make each. */
export interface Pictures {
  /** The folder a run writes them to, each at its `file` (run.ts compares them with the module's committed ones). */
  dir: string;
  jobs: PictureJob[];
}

/** One picture: the journey whose screenshots it uses, what it is, its look and its frames (one for a still). */
export interface PictureJob {
  journey: string;
  picture: Picture;
  look: GifLook;
  frames: PictureFrame[];
}

/** One frame of a picture: a step's screenshot (`shot` is its id) or a frame inside it (`<step>.<n>`). */
export interface PictureFrame {
  shot: string;
  caption: string;
  hold?: number;
  pointer?: [number, number];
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
 * each frame inside a step, as `<step>.<n>`). With `pictures`, also writes the module's pictures; the folder they
 * go to may be inside `outDir`, and then a picture no journey makes any more goes. Returns the files it wrote or
 * removed, relative to `outDir`.
 */
export async function writeJourneys(
  outDir: string, title: string, graphs: Graph[], shots: Map<string, Map<string, string>>, tools: Tools = realTools, pictures?: Pictures,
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
  if (pictures) await writePictures(outDir, pictures, shots, expected, changed, tools);

  for (const rel of listFiles(outDir)) {
    if (expected.has(rel)) continue;
    rmSync(join(outDir, rel));
    changed.push(rel);
  }
  removeEmptyDirs(outDir);
  return changed.sort();
}

/**
 * The pictures: frames inside steps are kept like step screenshots, then each picture is made from the kept files
 * and written only when its bytes differ, so a rerun within tolerance changes nothing.
 */
async function writePictures(outDir: string, pictures: Pictures, shots: Map<string, Map<string, string>>, expected: Set<string>, changed: string[], tools: Tools): Promise<void> {
  for (const job of pictures.jobs) {
    const out = join(pictures.dir, job.picture.file);
    const shown = relative(outDir, out);
    if (!shown.startsWith("..")) expected.add(shown);
    const name = job.journey;
    const frames: Frame[] = job.frames.map((f) => {
      const [step, n] = f.shot.split(".");
      const rel = n === undefined ? files.shot(name, step) : files.frame(name, step, Number(n));
      if (n !== undefined) {
        const src = shots.get(name)?.get(f.shot);
        if (!src) throw new Error(`journey ${name}: no screenshot for frame ${n} of step "${step}"`);
        keepShot(src, outDir, rel, changed, tools);
        expected.add(rel);
      }
      return { file: join(outDir, rel), caption: f.caption, ...(f.hold === undefined ? {} : { hold: f.hold }), ...(f.pointer ? { pointer: f.pointer } : {}) };
    });
    // Made in a folder of its own, so a failure leaves nothing next to the last one.
    const tmp = mkdtempSync(join(tmpdir(), "journey-picture-"));
    try {
      const next = join(tmp, basename(out));
      if (job.picture.kind === "gif") await tools.gif(frames, next, job.look);
      else if (job.picture.kind === "apng") await tools.apng(frames, next, job.look);
      else if (job.picture.kind === "board") await tools.board(frames, next, job.look);
      else await tools.still(frames[0], next, job.look);
      if (existsSync(out) && readFileSync(out).equals(readFileSync(next))) continue;
      mkdirSync(dirname(out), { recursive: true });
      copyFileSync(next, out);
      changed.push(shown);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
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

/** An animated PNG's frames as pictures in `dir` (by ffmpeg, which reads APNG), and each frame's time in 1/100 s. */
function apngFrames(file: string, dir: string): { files: string[]; delays: number[] } {
  mkdirSync(dir, { recursive: true });
  const r = tool("ffmpeg", ["-v", "error", "-i", file, "-fps_mode", "passthrough", join(dir, "frame-%04d.png")]);
  if (r.status !== 0) throw new Error(`ffmpeg could not split ${file}: ${r.output}`);
  const d = tool("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=duration_time", "-of", "csv=p=0", file]);
  if (d.status !== 0) throw new Error(`ffprobe could not read ${file}: ${d.output}`);
  const delays = d.output.trim().split("\n").filter(Boolean).map((t) => Math.round(Number(t) * 100));
  return { files: readdirSync(dir).filter((f) => f.endsWith(".png")).sort().map((f) => join(dir, f)), delays };
}

/**
 * How a fresh picture differs from the committed one, or null when it does not (`gifDifference` for an animation;
 * a still or a board must be the same picture within `tolerance`).
 */
export function pictureDifference(kind: Picture["kind"], committed: string, fresh: string, tools: Pick<Tools, "similar"> = realTools): string | null {
  if (kind === "gif" || kind === "apng") return gifDifference(committed, fresh, tools, kind === "apng" ? apngFrames : gifFrames);
  return tools.similar(committed, fresh) ? null : "it differs beyond the screenshot tolerance";
}

/**
 * How a fresh animated picture (a GIF, or an APNG with `frames` set to read one) differs from the committed one, or
 * null when it does not: the frame count and each frame's time must be equal, and each frame the same picture
 * within `tolerance` (GIF palettes may round colours apart).
 */
export function gifDifference(
  committed: string, fresh: string, tools: Pick<Tools, "similar"> = realTools, frames: (file: string, dir: string) => { files: string[]; delays: number[] } = gifFrames,
): string | null {
  const dir = mkdtempSync(join(tmpdir(), "journey-gif-compare-"));
  try {
    const a = frames(committed, join(dir, "a"));
    const b = frames(fresh, join(dir, "b"));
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
