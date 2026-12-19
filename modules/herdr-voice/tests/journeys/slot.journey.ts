// Journey J1.8 "Without the mic" (add-voice-dictation design 24, from the rc.2 hardware trial; herdr-app-ui spec
// "Control without the mic", "Mod places the mic on request"). The mic is optional, but whatever layout herdr shows,
// the key dictates and the dictation's progress and messages show at the mic's spot. Paths: the mic removed in the
// settings; a layout switched to that has no mic (one of the person's own, herdr's "Terminals", and herdr's "Herdr",
// which takes no spot: there the control is herdr's notifications); "Not here"; and herdr's "next layout" through every layout. Skipping the
// mic in setup is a path of J1.2. Every check asserts that the slot is drawn (it has a size), not only what it
// would show.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, waitMs } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr } from "../../../../scripts/journeys/journey.ts";
import { agentReady, dictateInSlot, expectEmptySlot, expectSlot, mod, openSettings, options, palette, popup, pressMessageButton, sharedValue } from "./helpers.ts";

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

  test("Herdr's own Terminals layout", async ({ herdr, journey, earful }) => {
    await start(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("switch-terminals", "You switch to herdr's own layout “Terminals”", { branch: "herdr's layout" }, () => herdr.do("layout.switch", { name: "terminals" }));
    await journey.check("terminals-copy-notice", "herdr shows your copy “Terminals + key” (herdr's own takes no changes); a note says it has no mic", async () => {
      await expect(herdr).toShowLayout("terminals-key");
      await expectSlot(herdr, "This layout has no mic · the key still dictates");
      await expect(herdr).toShowInMod(mod, "Add the mic");
      await expect(herdr).toShowInMod(mod, "Not here");
    });
    await dictateInSlot(herdr, journey, earful, terminal, text, "terminals");
    const seen = sharedValue(herdr, "herdr-voice.notices");
    await journey.you("back-and-again", "You switch back to the journey's layout, then to “Terminals” again", async () => {
      await herdr.do("layout.switch", { name: "journey" });
      await expect(herdr).toShowLayout("journey");
      await herdr.do("layout.switch", { name: "terminals" });
    });
    await journey.outcome("no-second-notice", "Your copy again, and no second note, even after a while: the spot stays empty", async () => {
      await expect(herdr).toShowLayout("terminals-key");
      // Past one heartbeat of the new copy (HEARTBEAT_MS), which is when a due notice would show.
      await new Promise((r) => setTimeout(r, 6500));
      await expect(herdr).not.toShowInMod(mod, "This layout has no mic");
      await expectEmptySlot(herdr);
      expect(sharedValue(herdr, "herdr-voice.notices")).toEqual(seen);
    });
    await journey.you("add-on-terminals-copy", "You open the settings and press A: “Add the mic”", async () => {
      await openSettings(herdr);
      await herdr.key("a");
    });
    await journey.outcome("mic-on-terminals-copy", "The mic is in your copy", async () => {
      await expect(herdr).toShowLayout("terminals-key");
      await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
      await herdr.key("Escape");
      await expect(herdr).not.toShowOverlay(mod);
    });
    await journey.you("away-and-back-mic", "You switch to the journey's layout and back to “Terminals”", async () => {
      await herdr.do("layout.switch", { name: "journey" });
      await expect(herdr).toShowLayout("journey");
      await herdr.do("layout.switch", { name: "terminals" });
    });
    await journey.outcome("mic-kept", "Your copy, with the mic you added: nothing undid it", async () => {
      await expect(herdr).toShowLayout("terminals-key");
      await new Promise((r) => setTimeout(r, 1500));
      await expect(herdr).toShowInMod(mod, "mic");
      await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
    });
  });

  test("Herdr's own Herdr layout", async ({ herdr, journey, earful }) => {
    await start(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("switch-main", "You switch to herdr's own layout “Herdr”", { branch: "Herdr" }, () => herdr.do("layout.switch", { name: "main" }));
    await journey.check("main-notice", "herdr stays on “Herdr”, which takes no mic spot; herdr's notification says the key still dictates, and offers Add the mic", async () => {
      await expect(herdr).toShowLayout("main");
      // On "Herdr" the control is herdr's own notifications, drawn by herdr's toast: the mod records what it posted.
      await expect(herdr).toShowOverlay("toast");
      await expect(herdr).toShowInMod(mod, "toast");
      await expect(herdr).toShowInMod(mod, "This layout has no mic · the key still dictates");
      await expect(herdr).toShowInMod(mod, "Click: Add the mic");
      await expect(herdr).not.toShowFloat("herdr-voice-mic");
    });
    await journey.you("press-key-main", "You press Ctrl+Space in the agent's pane", async () => {
      await herdr.do("pane.focus", { terminal });
      await herdr.key("space", "Control_L");
    });
    await journey.check("starting-main", "A notification says “Starting”, with a click to cancel", async () => {
      await expect(herdr).toShowOverlay("toast");
      await expect(herdr).toShowInMod(mod, "Starting");
      await expect(herdr).toShowInMod(mod, "Click to cancel");
    });
    await journey.service("recording-main", "The microphone opens: the notification says “Recording” and how to finish", async () => {
      earful.release("mic-open");
      await expect(herdr).toShowInMod(mod, "Recording");
      await expect(herdr).toShowInMod(mod, "Press the key again to finish · click to cancel");
    });
    await journey.you("finish-main", "You speak, then press Ctrl+Space again", () => herdr.key("space", "Control_L"));
    await journey.check("transcribing-main", "The notification says “Transcribing”", () => expect(herdr).toShowInMod(mod, "Transcribing"));
    await journey.outcome("inserted-main", "The text is in the agent's input; the notification says so, and that a click adds the mic", async () => {
      earful.release("transcribed");
      await expect(herdr).toShowInMod(mod, "Inserted");
      await expect(herdr).toShowInMod(mod, "This layout has no mic · click to add it");
      await expect(herdr).toShowInTerminal(terminal, `> ${text}`);
    });
    await journey.check("main-at-rest", "Then nothing shows: no notification of the mod's is left", () => expect(herdr).toShowInMod(mod, "nothing"));
    await journey.you("restart-main", "You restart herdr, which opens on “Herdr”", async () => {
      await herdr.do("app.restart", {}).catch(() => {});
      // herdr answers nothing while it restarts.
      await herdr.waitFor(async () => (await herdr.status().catch(() => null))?.layout === "main", waitMs, "herdr to be back on “Herdr”");
      await expect(herdr).toShowLayout("main");
    });
    await journey.check("catcher-back", "herdr opened the mod's window with “Herdr” again; it has said nothing yet", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(mod, "nothing");
    });
    await journey.you("press-key-after-restart", "You press Ctrl+Space again in the agent's pane", async () => {
      await herdr.do("pane.focus", { terminal });
      await herdr.key("space", "Control_L");
    });
    await journey.check("recording-after-restart", "The key dictates as before the restart", () => expect(herdr).toShowInMod(mod, "Recording"));
    await journey.you("cancel-main", "You open the palette and choose “Voice: cancel”", () => palette(herdr, "Voice: cancel"));
    await journey.outcome("discarded-main", "The notification says “Discarded”", () => expect(herdr).toShowInMod(mod, "Discarded"));
    await journey.you("palette-main", "You open the palette and choose “Voice: settings”", () => palette(herdr, "Voice: settings"));
    await journey.outcome("add-offered-main", "The settings say there is no mic here and offer “Add the mic”", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Add the mic");
    });
  });

  test("Not here", async ({ herdr, journey, earful }) => {
    await start(earful);
    await agentReady(herdr, journey);
    await journey.you("switch-own-not-here", "You switch to your own layout “Mine”, which has no mic", { branch: "not here" }, async () => {
      writeOwnLayout(herdr, "mine", "Mine");
      await herdr.do("layout.switch", { name: "mine" });
      await expect(herdr).toShowLayout("mine");
    });
    await journey.check("not-here-offered", "The note offers “Add the mic” and “Not here”", async () => {
      await expectSlot(herdr, "This layout has no mic · the key still dictates", { keep: true });
      await expect(herdr).toShowInMod(mod, "Not here", { keep: true });
    });
    await journey.you("choose-not-here", "You open the palette and choose “Voice: no mic spot in this layout”", () => palette(herdr, "Voice: no mic spot"));
    await journey.outcome("no-spot-here", "The spot is gone from “Mine”, and its file has no mic", async () => {
      await expect(herdr).not.toShowFloat("herdr-voice-mic");
      await herdr.waitFor(() => !readFileSync(join(herdr.home, "layouts/mine.json"), "utf8").includes("herdr-voice"), waitMs, "the spot to leave mine.json");
    });
    await journey.you("away-and-back-not-here", "You switch to the journey's layout and back to “Mine”", async () => {
      await herdr.do("layout.switch", { name: "journey" });
      await expect(herdr).toShowLayout("journey");
      await herdr.do("layout.switch", { name: "mine" });
      await expect(herdr).toShowLayout("mine");
    });
    await journey.outcome("still-not-here", "“Mine” stays as you left it: no spot, no note", async () => {
      await new Promise((r) => setTimeout(r, 2000));
      await expect(herdr).not.toShowFloat("herdr-voice-mic");
      expect(readFileSync(join(herdr.home, "layouts/mine.json"), "utf8")).not.toContain("herdr-voice");
    });
  });

  test("Every layout in turn", async ({ herdr, journey, earful }) => {
    await start(earful);
    await agentReady(herdr, journey);
    const shown: string[] = [];
    await journey.you("cycle", "You go to the next layout, again and again (herdr's “next layout”)", { branch: "next layout" }, async () => {
      for (let i = 0; i < 8; i++) {
        await herdr.do("layout.switch", {});
        // Long enough for the keeper to give the layout its slot, or herdr's own layout our copy.
        await new Promise((r) => setTimeout(r, 1500));
        shown.push((await herdr.status()).layout as string);
      }
    });
    await journey.outcome("every-layout", "Every layout comes in turn, “Herdr” itself among them; none is skipped", async () => {
      await expect(herdr).toShowLayout(shown[shown.length - 1]);
      const base = (n: string) => n.replace(/-(mic|key)$/, "");
      for (const name of ["main", "journey", "terminals", "win98"]) expect(shown.map(base), `${name} in ${shown.join(", ")}`).toContain(name);
      expect(shown, "“Herdr” is shown as itself").toContain("main");
    });
  });
});
