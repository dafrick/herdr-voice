// Journey J1.8 "Without the mic" (add-voice-dictation design 24, from the rc.2 hardware trial; herdr-app-ui spec
// "Control without the mic", "Mod places the mic on request"). The mic is optional, but whatever layout herdr shows,
// the key dictates and the dictation's progress and messages show at the mic's spot. Paths: the mic removed in the
// settings, and a layout switched to that has no mic (one of the person's own, and herdr's own). Skipping the mic in
// setup is a path of J1.2. Every check asserts that the slot is drawn (it has a size), not only what it would show.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr } from "../../../../scripts/journeys/journey.ts";
import { agentReady, dictateInSlot, expectEmptySlot, expectSlot, mod, openSettings, options, popup, pressMessageButton } from "./helpers.ts";

test.use({ journeyOptions: { ...options, shared: { "herdr-voice.setup-done": true } } });

const text = "Check the slot";

/** Earful whose microphone opens and whose text comes only when the journey says so (gates). */
async function start(earful: Earful) {
  await earful.start({
    audio: { source: "wav", path: earful.writeTone(120) },
    open_until: "mic-open",
    transcripts: [{ result: "text", text, delay_ms: 200, until: "transcribed" }],
  });
}

/** A layout of the person's own: herdr's "Herdr" as their file, without the mic. */
function writeOwnLayout(herdr: Herdr, name: string, title: string): void {
  const main = JSON.parse(readFileSync(join(herdr.home, "layouts/main.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(herdr.home, "layouts", `${name}.json`), `${JSON.stringify({ ...main, title }, null, 2)}\n`);
}

test.describe("J1.8 Without the mic", () => {
  test("Mic removed in the settings", async ({ herdr, journey, earful }) => {
    await start(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("remove-mic-slot", "You open the settings and press R: “Remove the mic”", { branch: "removed" }, async () => {
      await openSettings(herdr);
      await herdr.key("r");
      await expect(herdr).toShowInMod(popup, "Add the mic");
    });
    await journey.you("close-settings-slot", "You close the settings", () => herdr.key("Escape"));
    await journey.check("removed-notice", "Where the mic was, a note says once that the key still dictates, with Settings", async () => {
      // Kept for the next step, which presses its button.
      await expectSlot(herdr, "Mic removed · the key still dictates", { keep: true });
      await expect(herdr).toShowInMod(mod, "Settings", { keep: true });
      await expect(herdr).toShowNoNotes();
    });
    await journey.you("press-settings-key", "You open the palette and choose “Voice: press the message's button”", () => pressMessageButton(herdr));
    await journey.outcome("settings-from-notice", "The settings open, with “Add the mic”", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Add the mic");
    });
    await journey.you("close-settings-again", "You close the settings", () => herdr.key("Escape"));
    await journey.check("removed-empty", "The spot is empty; the note does not come back", async () => {
      await expect(herdr).not.toShowOverlay(mod);
      await expectEmptySlot(herdr);
    });
    await dictateInSlot(herdr, journey, earful, terminal, text, "removed");
  });

  test("Your own layout without the mic", async ({ herdr, journey, earful }) => {
    await start(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("switch-own", "You switch to your own layout “Mine”, which has no mic", { branch: "your layout" }, async () => {
      writeOwnLayout(herdr, "mine", "Mine");
      await herdr.do("layout.switch", { name: "mine" });
      await expect(herdr).toShowLayout("mine");
    });
    await journey.check("switched-notice", "At the mic's spot a note says once that this layout has no mic, with “Add the mic”", async () => {
      await expect(herdr).toShowLayout("mine");
      // Kept for the next step, which presses its button.
      await expectSlot(herdr, "This layout has no mic · the key still dictates", { keep: true });
      await expect(herdr).toShowInMod(mod, "Add the mic", { keep: true });
      await expect(herdr).toShowNoNotes();
    });
    await journey.you("press-add-key", "You open the palette and choose “Voice: press the message's button”", () => pressMessageButton(herdr));
    await journey.outcome("mic-added-own", "The mic is in your layout, at the bottom right; herdr still shows “Mine”", async () => {
      await expect(herdr).toShowLayout("mine");
      await expect(herdr).toShowInMod(mod, "mic");
      await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
    });
    await journey.you("press-key-own", "You press Ctrl+Space in the agent's pane", async () => {
      await herdr.do("pane.focus", { terminal });
      await herdr.key("space", "Control_L");
    });
    await journey.check("starting-own", "The mic says “Starting”", () => expectSlot(herdr, "Starting"));
  });

  test("Herdr's own layout", async ({ herdr, journey, earful }) => {
    await start(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("switch-main", "You switch to herdr's own layout, “Herdr”", { branch: "herdr's layout" }, () => herdr.do("layout.switch", { name: "main" }));
    await journey.check("main-copy-notice", "herdr shows your copy “Herdr + key” (herdr's own takes no changes); a note says it has no mic", async () => {
      await expect(herdr).toShowLayout("main-key");
      await expectSlot(herdr, "This layout has no mic · the key still dictates");
      await expect(herdr).toShowInMod(mod, "Add the mic");
    });
    await dictateInSlot(herdr, journey, earful, terminal, text, "main");
    await journey.you("back-and-again", "You switch back to the journey's layout, then to “Herdr” again", async () => {
      await herdr.do("layout.switch", { name: "journey" });
      await expect(herdr).toShowLayout("journey");
      await herdr.do("layout.switch", { name: "main" });
    });
    await journey.outcome("no-second-notice", "Your copy again, and no second note: the spot stays empty", async () => {
      await expect(herdr).toShowLayout("main-key");
      await new Promise((r) => setTimeout(r, 1000));
      await expectEmptySlot(herdr);
    });
  });
});
