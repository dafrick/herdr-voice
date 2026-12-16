// Journey J1.1 "Dictate into an agent" (add-voice-dictation task 10.1; herdr-app-ui spec "Inline mic control in
// three sizes", "Keyboard toggle", "Palette entries", "Discarded and no-microphone states"): press the key, click
// the mic or use the palette, speak, finish, and the text lands in the agent's input without being sent. Earful
// runs in test mode: a steady tone as the microphone, a scripted transcript.
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr, Journey } from "../../../../scripts/journeys/journey.ts";
import { agentReady, clickMic, mod, options } from "./helpers.ts";

test.use({ journeyOptions: options });

const text = "Add a test for the parser";

async function startEarful(earful: Earful) {
  await earful.start({ audio: { source: "wav", path: earful.writeTone() }, transcripts: [{ result: "text", text, delay_ms: 400 }] });
}

async function recording(herdr: Herdr, journey: Journey) {
  await journey.check("recording", "The mic grows into × · level meter · ■ and records", async () => {
    await expect(herdr).toShowInMod(mod, "recording");
  });
}

async function inserted(herdr: Herdr, journey: Journey, terminal: string) {
  await journey.outcome("inserted", "The text is in the agent's input, not sent; the mic shows a check, no notification", async () => {
    await expect(herdr).toShowInMod(mod, "inserted");
    await expect(herdr).toShowInTerminal(terminal, `> ${text}`);
    await expect(herdr).not.toShowInTerminal(terminal, "sent:");
    await expect(herdr).toShowNoNotes();
  });
  await journey.check("back-to-mic", "The mic is back, ready for the next dictation", async () => {
    await expect(herdr).toShowInMod(mod, "mic");
  });
}

test.describe("J1.1 Dictate into an agent", () => {
  test("By key", async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key", "You press Ctrl+Space in the agent's pane", { branch: "key" }, () => herdr.key("space", "Control_L"));
    await recording(herdr, journey);
    await journey.you("press-key-again", "You speak, then press Ctrl+Space again", { branch: "key" }, () => herdr.key("space", "Control_L"));
    await inserted(herdr, journey, terminal);
  });

  test("By click", async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("click-mic", "You click the mic", { branch: "click" }, () => clickMic(herdr));
    await recording(herdr, journey);
    await journey.you("click-finish", "You speak, then click ■", { branch: "click" }, () => clickMic(herdr, "right"));
    await inserted(herdr, journey, terminal);
  });

  test("From the palette", async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("palette", "You open the palette and type “Dictate”", { branch: "palette" }, async () => {
      await herdr.key("p", "Control_L", "Shift_L");
      await herdr.type("Dictate: start");
      await expect.poll(async () => (await herdr.status()).overlays.length, { timeout: 10_000 }).toBeGreaterThan(0);
    });
    await journey.you("palette-choose", "You choose “Dictate: start or finish”", () => herdr.key("Return"));
    await recording(herdr, journey);
    await journey.you("press-key-again", "You speak, then press Ctrl+Space again", { branch: "key" }, () => herdr.key("space", "Control_L"));
    await inserted(herdr, journey, terminal);
  });

  test("Cancel", async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key", "You press Ctrl+Space in the agent's pane", { branch: "key" }, () => herdr.key("space", "Control_L"));
    await recording(herdr, journey);
    await journey.you("click-cancel", "You click ×", { branch: "cancel" }, () => clickMic(herdr, "left"));
    await journey.outcome("discarded", "The mic says Discarded, nothing is typed and nothing is notified", async () => {
      await expect(herdr).toShowInMod(mod, "Discarded");
      await expect(herdr).not.toShowInTerminal(terminal, "Add a test");
      await expect(herdr).toShowNoNotes();
    });
    await journey.check("back-to-mic-empty", "The mic is back and the agent's input is still empty", async () => {
      await expect(herdr).toShowInMod(mod, "mic");
    });
  });

  test("No terminal focused", async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    await journey.note("start-empty", "No space is open; the mic sits at the bottom right, dimmed", async () => {});
    await journey.check("dimmed", "The mic is dimmed: there is no terminal to dictate into", async () => {
      await expect(herdr).toShowInMod(mod, "dimmed");
    });
    await journey.you("press-key-empty", "You press Ctrl+Space", { branch: "no terminal" }, () => herdr.key("space", "Control_L"));
    await journey.outcome("focus-a-terminal", "The mic says “Focus a terminal to dictate” and starts nothing", async () => {
      await expect(herdr).toShowInMod(mod, "Focus a terminal to dictate");
    });
  });
});
