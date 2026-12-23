# Design

## 1. Pictures, not a demo

`JourneyOptions.pictures` replaces `demo`. A picture has a file (in the module folder), a kind and a look:

- `gif` or `apng`: the path's frames, each held for its step's time; `start` names the step the animation starts
  at, so its first frame (the still a viewer without animation shows) can be any step.
- `still`: one step's screenshot.
- `crop`, then `canvas` (a size and the part of the crop to centre on it, padded with the crop's top-left colour),
  then `width`; `ring` draws a red hand-drawn ellipse around a box, `pointer` on a step draws the mouse pointer.

The ring is drawn by ImageMagick: a wobbly ellipse with a fixed seed that holds the box's corners and overshoots its
start, as a pen would. A still is PNG without dates, so reruns give the same bytes. An APNG is written by ffmpeg
(`-f apng -plays 0`, `-final_delay` for the last frame) and compared frame by frame like the GIF.

`journey-check` fails when a picture is not committed, is out of date, or (when every path ran) a file in the
module's `docs/` is no picture of any journey. `journey-run` rewrites only pictures that changed.

## 2. Drawing larger

`zoom` uses herdr's own zoom (`app.zoom_in`, steps of 0.1); the window stays the same size. herdr reports float
bounds in unzoomed units, so a path that clicks the mic uses `scale` instead: the display scale
(`GPUI_X11_SCALE_FACTOR`), under which bounds stay exact (`Herdr.windowPoint`). At a scale the window's bottom row
no longer fits, which the preview crops away.

## 3. The preview

The preview journey floats the mic at the left edge, centred (`edge: left`), which grows it right: a standalone
picture reads left to right. The mod's own CSS and SVG draw it; the in-app placement is unchanged. The fake
agent draws only a prompt line, `› ` and its input, on the row above the mic (`--prompt <row>`), and a 40 px
sidebar leaves a plain background. The mod inserts the transcript there in one go, as in herdr. The cursor blinks
by frames: F12 tells the fake agent to hide or show it, so the window is still for each screenshot. The canvas is
880 x 550 (16:10), the prompt and the mic centred. `preview.png` is the last step alone, scaled to 960 x 600, the
size the gallery draws its cards at; `docs/card-animation.png` is the whole path, scaled to 720 x 450.

## 4. Speech in the test script

`audio.holds` in an Earful test script (`[{ at_ms, until }]`) stops the WAV at `at_ms` until the gate file
`until` exists. While held, the source writes `<until>.held`, then trickles the next sample every 100 ms, so the
capture does not report a lost microphone, and the meter keeps its level. The journey fixture writes a WAV of
chosen 100 ms levels (`speechWav`), waits for each `.held` and takes a frame.

## 5. The gallery takes a static PNG only

The gallery's processor shows a plain static PNG only. 0.1.0 to 0.1.2 shipped an APNG as `preview.png`, and the
gallery showed no picture: its index (assets.herdr.dev/mods/index.json) had `hasPreview: true` and no `previewUrl`.
Of about 1,750 entries, the only other two like it were an 8.5 MB 3456 x 2158 PNG and a JPEG named `.png`; every
card with a picture is a static PNG. (An earlier version of this design said the gallery served the file byte for
byte, so an APNG would animate; it does not.) So `preview.png` is a still of the end, 16:10 and 960 wide, under
2 MB, and a unit test (`cardProblems`, `scripts/release.test.ts`) and `release.ts mod-pack` refuse any other.
