// Journey J1.5 "Time limit, key in another pane, settings" (add-voice-dictation task 10.5; herdr-app-ui spec "Last
// 30 seconds", "Busy states", "Result and settings popup"). Earful in test mode with a tone as the microphone.
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import type { Earful } from "../../../../scripts/journeys/journey.ts";
import { agentReady, floatBounds, mod, openAgent, options, popup } from "./helpers.ts";

test.use({ journeyOptions: options });

async function start(earful: Earful, text: string) {
  await earful.start({ audio: { source: "wav", path: earful.writeTone(120) }, transcripts: [{ result: "text", text, delay_ms: 300 }] });
}

test.describe("J1.5 Time limit, key in another pane, settings", () => {
  test("Time limit", async ({ herdr, journey, earful }) => {
    // A 32-second limit, so the last 30 seconds start at once.
    earful.writeConfig("limit_s = 32\n");
    await start(earful, "Stopped at the limit");
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key-limit", "You press Ctrl+Space and keep talking", async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "countdown", { timeout: 10_000, keep: true });
    });
    await journey.check("countdown", "In the last 30 seconds the mic counts down in the warning colour", async () => {
      await expect(herdr).toShowInMod(mod, "countdown", { timeout: 10_000 });
    });
    await journey.service("limit", "The limit is reached", { branch: "limit" }, async () => {
      await expect(herdr).toShowInMod(mod, "inserted", { timeout: 45_000, keep: true });
    });
    await journey.outcome("limit-inserted", "Earful finished at the limit: the text is in the agent's input", async () => {
      await expect(herdr).toShowInTerminal(terminal, "> Stopped at the limit");
      await expect(herdr).toShowInMod(mod, "inserted");
    });
  });

  test("Key in another pane", async ({ herdr, journey, earful }) => {
    await start(earful, "Only for the first pane");
    const first = await agentReady(herdr, journey);
    let second = "";
    await journey.note("second-pane", "A second agent, “api”, runs beside it", async () => {
      second = await openAgent(herdr, { title: "api", place: "right" });
      await herdr.do("pane.focus", { terminal: first });
    });
    await journey.you("press-key-first", "You press Ctrl+Space in the first agent's pane", () => herdr.key("space", "Control_L"));
    await journey.check("recording-first", "The mic records for the first agent", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("focus-api", "You click into “api” and press Ctrl+Space", { branch: "other pane" }, async () => {
      await herdr.do("pane.focus", { terminal: second });
      await herdr.key("space", "Control_L");
    });
    await journey.outcome("busy", "The mic says “Busy · in agent” with ×, and keeps recording for the first agent", async () => {
      await expect(herdr).toShowInMod(mod, "Busy · in agent");
    });
    await journey.you("back-to-first", "You go back to the first agent and press Ctrl+Space", async () => {
      await herdr.do("pane.focus", { terminal: first });
      await herdr.key("space", "Control_L");
    });
    await journey.outcome("first-inserted", "The text is in the first agent's input, not in api's", async () => {
      await expect(herdr).toShowInTerminal(first, "> Only for the first pane");
      await expect(herdr).not.toShowInTerminal(second, "Only for the first pane");
      await expect(herdr).toShowInMod(mod, "inserted");
    });
  });

  test("Settings locked while recording", async ({ herdr, journey, earful }) => {
    await start(earful, "Settings wait");
    await agentReady(herdr, journey);
    await journey.you("press-key", "You press Ctrl+Space and keep talking", () => herdr.key("space", "Control_L"));
    await journey.you("open-settings", "You right-click the mic", { branch: "settings" }, async () => {
      const [x, y, w, h] = await floatBounds(herdr);
      await herdr.click(Math.round(x + w / 2), Math.round(y + h / 2), 3);
    });
    await journey.outcome("locked", "The popup's Save is disabled: settings apply once the dictation ends", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Save disabled");
    });
    await journey.you("finish-from-key", "You press Ctrl+Space to finish", () => herdr.key("space", "Control_L"));
    await journey.outcome("unlocked", "With the dictation done, Save works again", async () => {
      await expect(herdr).toShowInMod(popup, "Save");
    });
  });
});
