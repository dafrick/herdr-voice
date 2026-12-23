// The README demo (add-readme-demo): one path of about 14 s, from an agent waiting for a prompt to the person
// sending what they said and then edited. Its GIF is docs/demo.gif. Earful's gates hold Starting and Transcribing,
// and every frame is a settled screenshot, so each run gives the same frames.
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import { mod, openAgent, options } from "./helpers.ts";

// herdr's zoom at 1.3, so the mic reads in a README. The GIF shows the terminal pane: the sidebar and the tab bar
// say nothing about dictation. docs/layout.png shows the whole window while you speak, with a ring around the
// mic, so a reader sees where it sits. Both show herdr's dark theme, as herdr.dev does.
test.use({
  journeyOptions: {
    ...options,
    appearance: "dark",
    zoom: 1.3,
    pictures: [
      { file: "docs/demo.gif", kind: "gif", crop: { x: 300, y: 52, width: 792, height: 645 }, width: 792 },
      {
        file: "docs/layout.png",
        kind: "still",
        step: "demo-speak",
        ring: { x: 853, y: 636, width: 224, height: 46 },
        canvas: { width: 1180, height: 785, centre: { x: 0, y: 0, width: 1100, height: 705 } },
      },
    ],
  },
});

const said = "Add a test for the login flow";
const typed = " with a wrong password";

test.describe("Demo: dictate a prompt", () => {
  test("README", async ({ herdr, journey, earful }) => {
    await earful.start({
      open_until: "mic-open",
      audio: { source: "wav", path: earful.writeTone() },
      transcripts: [{ result: "text", text: said, until: "transcribed" }],
    });
    let terminal = "";
    await journey.note("demo-agent", "Your agent waits for a prompt", { hold: 1500 }, async () => {
      terminal = await openAgent(herdr, { look: "demo" });
    });
    await journey.you("demo-press", "You press Ctrl+Space: the mic starts", { hold: 1200 }, async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "Starting");
    });
    await journey.you("demo-speak", `You say “${said}”`, { hold: 2600 }, async () => {
      earful.release("mic-open");
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("demo-finish", "You press Ctrl+Space again: it transcribes", { hold: 1200 }, async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "Transcribing");
    });
    await journey.outcome("demo-inserted", "The text is in the prompt, not sent", { hold: 2000 }, async () => {
      earful.release("transcribed");
      await expect(herdr).toShowInMod(mod, "inserted");
      await expect(herdr).toShowInTerminal(terminal, `▸ ${said}`);
      await expect(herdr).not.toShowInTerminal(terminal, `» ${said}`);
      await expect(herdr).toShowNoNotes();
    });
    await journey.you("demo-edit", "You add to it", { hold: 1200 }, async () => {
      await expect(herdr).toShowInMod(mod, "mic");
      // One frame per word, so it reads as typing; the last word is the step's own screenshot.
      const words = typed.match(/ \S+/g)!;
      for (const [i, word] of words.entries()) {
        await herdr.type(word);
        await expect(herdr).toShowInTerminal(terminal, `▸ ${said}${words.slice(0, i + 1).join("")}`);
        if (i < words.length - 1) await journey.frame({ hold: 300 });
      }
    });
    await journey.outcome("demo-sent", "You press Enter yourself, and the agent starts", { hold: 2500 }, async () => {
      await herdr.key("Return");
      await expect(herdr).toShowInTerminal(terminal, `» ${said}${typed}`);
      await expect(herdr).toShowInTerminal(terminal, "Working…");
    });
  });
});
