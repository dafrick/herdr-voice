import { test } from "node:test";
import assert from "node:assert/strict";
import { checkHold } from "./journey.ts";
import type { Picture } from "./journey.ts";
import { modulePictures, pictureJob } from "./reporter.ts";

const steps = [
  { id: "open", kind: "you" as const, title: "Open", checks: [], hold: 1500 },
  { id: "type", kind: "you" as const, title: "Type", checks: [], pointer: [5, 6] as [number, number], frames: [{ hold: 70 }, { caption: "Typed", hold: 80, pointer: [1, 2] as [number, number] }] },
];
const with_ = (pictures: Picture[], zoom = 1) => ({ paths: [{ name: "README", steps }], pictures: { pictures, zoom } });

test("an animated picture shows each step's frames, then its screenshot, captioned with titles, with pointers, cropped as the journey says", () => {
  const crop = { x: 1, y: 2, width: 3, height: 4 };
  const gif: Picture = { file: "docs/demo.gif", kind: "gif", crop };
  assert.deepEqual(pictureJob("demo", with_([gif]), gif), {
    journey: "demo",
    picture: gif,
    look: { width: 800, crop, scale: 1 },
    frames: [
      { shot: "open", caption: "Open", hold: 1500 },
      { shot: "type.1", caption: "Type", hold: 70 },
      { shot: "type.2", caption: "Typed", hold: 80, pointer: [1, 2] },
      { shot: "type", caption: "Type", hold: undefined, pointer: [5, 6] },
    ],
  });
  // An APNG is as wide as its crop unless it says otherwise, and draws its pointer as large as the journey's zoom.
  const apng: Picture = { file: "preview.png", kind: "apng", crop };
  assert.deepEqual(pictureJob("demo", with_([apng], 3), apng).look, { width: 3, crop, scale: 3 });
  // A header goes into the look, with its canvas.
  const canvas = { width: 10, height: 5, centre: crop };
  const header = { height: 2, x: 1, lines: [{ text: "name", size: 1, colour: "#ffffff", y: 0 }] };
  const social: Picture = { file: "docs/social.gif", kind: "gif", crop, canvas, header };
  assert.deepEqual(pictureJob("demo", with_([social]), social).look, { width: 800, crop, canvas, header, scale: 1 });
  const two = { paths: [{ name: "a", steps }, { name: "b", steps }], pictures: { pictures: [gif], zoom: 1 } };
  assert.throws(() => pictureJob("demo", two, gif), /journey demo has 2 paths; an animated picture \(docs\/demo.gif\) needs one/);
  // `start`: the same loop, from the first frame of that step, so a still viewer shows it.
  const started: Picture = { ...apng, start: "type" };
  assert.deepEqual(pictureJob("demo", with_([started]), started).frames.map((f) => f.shot), ["type.1", "type.2", "type", "open"]);
  assert.throws(() => pictureJob("demo", with_([started]), { ...started, start: "nope" }), /starts at step "nope", which its path does not take/);
});

test("a still is one step's screenshot, from any path, with its ring; a step no path takes fails", () => {
  const ring = { x: 9, y: 9, width: 9, height: 9 };
  const still: Picture = { file: "docs/layout.png", kind: "still", step: "open", ring };
  const two = { paths: [{ name: "a", steps: [] }, { name: "b", steps }], pictures: { pictures: [still], zoom: 1 } };
  assert.deepEqual(pictureJob("j", two, still), { journey: "j", picture: still, look: { width: 1100, ring, scale: 1 }, frames: [{ shot: "open", caption: "Open" }] });
  assert.throws(() => pictureJob("j", two, { ...still, step: "nope" }), /picture docs\/layout.png is the screenshot of step "nope", which no path takes/);
});

test("a board is one frame per panel, from any path, as wide as the board; it takes no frames, holds or pointers", () => {
  const crop = { x: 1, y: 2, width: 3, height: 4 };
  const board = {
    width: 120, height: 75,
    panels: [{ step: "type", crop, at: [0, 0] as [number, number] }, { step: "open", crop, at: [50, 0] as [number, number] }],
    arrows: [{ from: [10, 5] as [number, number], to: [40, 5] as [number, number], label: "next", size: 20 }],
  };
  const header = { height: 0, x: 1, lines: [{ text: "name", size: 1, colour: "#ffffff", y: 0 }] };
  const card: Picture = { file: "preview.png", kind: "board", board, header };
  const two = { paths: [{ name: "a", steps: [] }, { name: "b", steps }], pictures: { pictures: [card], zoom: 1 } };
  assert.deepEqual(pictureJob("j", two, card), {
    journey: "j", picture: card, look: { width: 120, board, header, scale: 1 },
    frames: [{ shot: "type", caption: "Type" }, { shot: "open", caption: "Open" }],
  });
  assert.equal(pictureJob("j", two, { ...card, width: 96 }).look.width, 96);
  const missing: Picture = { ...card, board: { ...board, panels: [{ step: "nope", crop, at: [0, 0] }] } };
  assert.throws(() => pictureJob("j", two, missing), /picture preview.png has a panel of step "nope", which no path takes/);
  assert.throws(() => pictureJob("j", two, { file: "p.png", kind: "board" }), /picture p.png is a board without its board/);
  const plain = { kind: "you" as const, title: "Step", checks: [] };
  const held = { paths: [{ name: "P", steps: [{ id: "type", ...plain, hold: 500 }, { id: "open", ...plain }] }], pictures: { pictures: [card], zoom: 1 } };
  assert.throws(() => modulePictures([["j", held]]), /journey j: journey.frame\(\), hold and pointer are for a journey with an animated picture/);
});

test("only a journey with an animated picture may take frames, set hold or draw a pointer; two pictures never share a file", () => {
  const plain = { kind: "you" as const, title: "Step", checks: [] };
  const gif: Picture = { file: "docs/demo.gif", kind: "gif" };
  const demo = { paths: [{ name: "README", steps: [{ id: "a", ...plain, hold: 300 }] }], pictures: { pictures: [gif], zoom: 1 } };
  const other = { paths: [{ name: "P", steps: [{ id: "b", ...plain }] }] };
  assert.deepEqual(modulePictures([["other", other]]), []);
  assert.deepEqual(modulePictures([["demo", demo], ["other", other]]).map((j) => j.picture.file), ["docs/demo.gif"]);
  assert.throws(() => modulePictures([["a", demo], ["b", demo]]), /two pictures write docs\/demo.gif: journeys a and b/);
  const still = { pictures: [{ file: "docs/s.png", kind: "still" as const, step: "b" }], zoom: 1 };
  const framed = { paths: [{ name: "P", steps: [{ id: "b", ...plain, frames: [{}] }] }] };
  const held = { paths: [{ name: "P", steps: [{ id: "b", ...plain, hold: 500 }] }] };
  const pointed = { paths: [{ name: "P", steps: [{ id: "b", ...plain, pointer: [1, 1] as [number, number] }] }], pictures: still };
  for (const j of [framed, held, pointed]) assert.throws(() => modulePictures([["other", j]]), /journey other: journey.frame\(\), hold and pointer are for a journey with an animated picture/);
});

test("a hold is whole milliseconds, at least 20", () => {
  for (const ok of [undefined, 20, 300]) assert.doesNotThrow(() => checkHold(ok, "step"));
  for (const bad of [19, 0, -5, 20.5]) assert.throws(() => checkHold(bad, "step \"x\""), /step "x": hold .*: give whole milliseconds, at least 20/);
});
