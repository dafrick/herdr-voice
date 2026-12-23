// The gallery card (herdr.dev/mods): the mic, large, under an agent's prompt, as it takes a prompt. It waits; you
// click it; it starts; it records while you speak, its meter moving and the prompt's cursor blinking; you click ■;
// it transcribes; the mod inserts the text in one go, with the check mark. The card, ../../preview.png, is a still of
// that end, since the gallery shows only a static PNG; ../../docs/card-animation.png is the whole path as an
// animated PNG that starts at that end. For these pictures alone the mic sits on the left, half way down, and grows
// to the right; in herdr it sits at the bottom right and grows to the left. It runs in herdr's dark theme, as
// herdr.dev and most of its gallery's cards are dark. The same run makes the social pictures, docs/social.gif and
// docs/social-preview.png: the card with the mod's name and where to get it above.
import { expect, test, waitMs } from "../../../../scripts/journeys/journey.ts";
import type { Herdr } from "../../../../scripts/journeys/journey.ts";
import { clickMic, floatBounds, mod, openAgent, options } from "./helpers.ts";

/** Speech for the meter: one level per 100 ms, as a voice rises and falls. */
const speech = [
  0.1, 0.2, 0.55, 0.78, 0.62, 0.85, 0.7, 0.4, 0.66, 0.88, 0.74, 0.5, 0.3, 0.6, 0.82, 0.9, 0.68, 0.45, 0.72, 0.86,
  0.58, 0.35, 0.64, 0.8, 0.92, 0.7, 0.52, 0.76, 0.6, 0.42, 0.7, 0.84, 0.66, 0.5, 0.3, 0.2,
];
/** Where the audio pauses for a frame, in ms: the meter's eight bars show the 800 ms before each. */
const holds = [1000, 1300, 1600, 1900, 2200];

const mic = options.floating!.main[0] as Record<string, unknown>;
/** The pane around the prompt and the mic (screenshot pixels), and the part the pictures centre. */
const crop = { x: 110, y: 200, width: 970, height: 480 };
const centre = { x: 120, y: 262, width: 760, height: 210 };
/** The card's 16:10 canvas, centred on the prompt and the mic. */
const canvas = { width: 880, height: 550, centre };
/**
 * The social pictures (a Discord or X post, GitHub's social preview): the card at 2:1 under a header with the mod's
 * name and where to get it, its lines starting where the prompt does, in the colours of herdr's dark theme
 * (foreground, muted, and the check mark's blue).
 */
const social = {
  crop,
  canvas: { width: 1040, height: 520, centre },
  header: {
    height: 210,
    x: 144,
    lines: [
      { text: "herdr-voice", size: 56, colour: "#e8e9eb", bold: true, y: 50 },
      { text: "local dictation for Herdr on Linux", size: 26, colour: "#a9adb3", y: 120 },
      { text: "herdr.dev/mods · github.com/dafrick/herdr-voice", size: 22, colour: "#78abff", y: 162 },
    ],
  },
};
test.use({
  journeyOptions: {
    ...options,
    appearance: "dark",
    // The display's scale, not herdr's zoom: the path clicks the mic where `bounds` says it is.
    scale: 3,
    floating: { main: [{ ...mic, edge: "left", align: "center" }] },
    // The card is the end alone: the gallery shows only a static PNG, at 960 x 600. The animation is kept beside it.
    pictures: [
      { file: "preview.png", kind: "still", step: "preview-done", crop, canvas, width: 960 },
      { file: "docs/card-animation.png", kind: "apng", start: "preview-done", crop, canvas, width: 720 },
      // It starts at the end too, so a post that shows only the first frame shows the text and the check.
      { file: "docs/social.gif", kind: "gif", start: "preview-done", ...social, width: 800 },
      // GitHub's size; everything is well inside its safe area (40 px from each edge).
      { file: "docs/social-preview.png", kind: "still", step: "preview-done", ...social, width: 1280 },
    ],
  },
});

/** What you say, which the mod inserts into the prompt in one go. */
const said = "Talk to your agent, right in Herdr.";
/** The prompt's terminal row: just above the mic. */
const promptRow = 2;

/** Where the pointer rests between clicks, in window pixels: off the mic, where the picture does not show it. */
const rest: [number, number] = [1150, 830];

/** Moves the pointer onto a part of the mic; returns where to draw it (screenshot pixels). */
async function pointAt(herdr: Herdr, part: "middle" | "right"): Promise<[number, number]> {
  const [x, y, w, h] = await floatBounds(herdr);
  const at = part === "middle" ? x + w / 2 : x + w - 24;
  await herdr.sandbox(["move", ...rest.map(String), ...herdr.windowPoint(at, y + h / 2).map(String)]);
  return herdr.shotPoint(at, y + h / 2);
}

test.describe("Preview: the mic takes a prompt", () => {
  test("Gallery card", async ({ herdr, journey, earful }) => {
    let terminal = "";
    await earful.start({
      open_until: "mic-open",
      audio: { source: "wav", path: earful.writeSpeech(speech), holds: holds.map((at_ms, i) => ({ at_ms, until: `speak-${i + 1}` })) },
      transcripts: [{ result: "text", text: said, until: "transcribed" }],
    });
    await journey.note("preview-idle", "The mic waits", { hold: 1400 }, async () => {
      // A narrow sidebar leaves the large mic room to grow.
      await herdr.do("layout.resize", { id: "sidebar", px: 40 });
      terminal = await openAgent(herdr, { promptRow });
      await expect(herdr).toShowInMod(mod, "mic");
    });
    // The pointer is drawn only while it points at what you click; the screenshot does not show the real one.
    await journey.you("preview-point", "You point at it", { hold: 700, pointer: await pointAt(herdr, "middle") }, async () => {
      await expect(herdr).toShowInMod(mod, "mic");
    });
    await journey.you("preview-click", "You click it: it starts", { hold: 700 }, async () => {
      await clickMic(herdr, "middle", rest);
      await expect(herdr).toShowInMod(mod, "Starting");
    });
    await journey.you("preview-speak", "You speak: it records", { hold: 300 }, async () => {
      earful.release("mic-open");
      await expect(herdr).toShowInMod(mod, "recording");
      for (const [i] of holds.entries()) {
        await earful.held(`speak-${i + 1}`);
        if (i === holds.length - 1) break;
        // The cursor blinks: F12 hides or shows it (fake-agent.mjs), and the window is still for each frame.
        await herdr.key("F12");
        await journey.frame({ hold: 300 });
        earful.release(`speak-${i + 1}`);
      }

    });
    // The audio stays held at the last frame while you point at ■, so the meter holds still.
    const stop = await pointAt(herdr, "right");
    await journey.you("preview-point-stop", "You point at ■", { hold: 700, pointer: stop }, async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("preview-finish", "You click ■: it transcribes", { hold: 1200 }, async () => {
      await clickMic(herdr, "right", rest);
      await expect(herdr).toShowInMod(mod, "Transcribing");
    });
    await journey.outcome("preview-done", "The text is in the prompt", { hold: 3000 }, async () => {
      earful.release("transcribed");
      await expect(herdr).toShowInMod(mod, "inserted");
      await herdr.waitFor(async () => (await herdr.terminalText(terminal)).includes(said), waitMs, "the text in the prompt");
    });
  });
});
