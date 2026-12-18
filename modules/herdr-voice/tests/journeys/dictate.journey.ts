// Journey J1.1 "Dictate into an agent" (add-voice-dictation tasks 10.1, 10.6; herdr-app-ui spec "Inline mic control
// in three sizes", "Starting state", "Keyboard toggle", "Palette entries", "Discarded and no-microphone states"): press the key, click
// the mic or use the palette, speak, finish, and the text lands in the agent's input without being sent. Earful
// runs in test mode: a steady tone as the microphone, a scripted transcript.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test, waitMs } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr, Journey } from "../../../../scripts/journeys/journey.ts";
import { agentReady, clickHoverCancel, clickMic, mod, openAgent, options } from "./helpers.ts";

test.use({ journeyOptions: options });

const text = "Add a test for the parser";

async function startEarful(earful: Earful) {
  await earful.start({ audio: { source: "wav", path: earful.writeTone() }, transcripts: [{ result: "text", text, delay_ms: 400 }] });
}

/** Earful set up but not running: the mod's first press starts it (`earful service connect`), as after a login. */
async function setUpNotRunning(earful: Earful) {
  const release = await earful.serveRelease({ tarball: false });
  for (const m of release.models.filter((m) => m.id === "base" || m.vad)) earful.installModel(m);
  // The microphone opens only when the path releases the gate "mic-open", so Starting holds for its screenshot.
  earful.script({ models: release.models, open_until: "mic-open", audio: { source: "wav", path: earful.writeTone() }, transcripts: [{ result: "text", text, delay_ms: 400 }] });
}

/** A transcription that ends only when the path releases the gate "transcribed", so the person can act meanwhile. */
async function startSlowEarful(earful: Earful) {
  await earful.start({ audio: { source: "wav", path: earful.writeTone() }, transcripts: [{ result: "text", text, until: "transcribed" }] });
}

async function transcribing(herdr: Herdr, journey: Journey, id = "press-key-finish-slow", check = "transcribing") {
  await journey.you(id, "You speak, then press Ctrl+Space again", { branch: "slow" }, async () => {
    await herdr.key("space", "Control_L");
    await expect(herdr).toShowInMod(mod, "Transcribing", { keep: true });
  });
  await journey.check(check, "The mic shrinks to a spinner and “Transcribing”", async () => {
    await expect(herdr).toShowInMod(mod, "Transcribing");
  });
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

  test.describe("after setup", () => {
    // The palette's entry opens setup until setup has ended; after it, it starts and finishes as the key does.
    test.use({ journeyOptions: { ...options, shared: { "herdr-voice.setup-done": true } } });

    test("From the palette", async ({ herdr, journey, earful }) => {
      await startEarful(earful);
      const terminal = await agentReady(herdr, journey);
      await journey.you("palette", "You open the palette and type “Voice: start”", { branch: "palette" }, async () => {
        await herdr.key("p", "Control_L", "Shift_L");
        await herdr.type("Voice: start");
        await expect.poll(async () => (await herdr.status()).overlays.length).toBeGreaterThan(0);
      });
      await journey.you("palette-choose", "You choose “Voice: start or finish”", () => herdr.key("Return"));
      await recording(herdr, journey);
      await journey.you("press-key-again", "You speak, then press Ctrl+Space again", { branch: "key" }, () => herdr.key("space", "Control_L"));
      await inserted(herdr, journey, terminal);
    });
  });

  test("Two dictations in a row", async ({ herdr, journey, earful }) => {
    await earful.start({
      audio: { source: "wav", path: earful.writeTone() },
      transcripts: [
        { result: "text", text: "Add a test for the parser", delay_ms: 300 },
        { result: "text", text: "and run it", delay_ms: 300 },
      ],
    });
    const terminal = await agentReady(herdr, journey);
    await journey.you("first-dictation", "You dictate “Add a test for the parser” with Ctrl+Space", { branch: "two in a row" }, async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "recording", { keep: true });
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInTerminal(terminal, "> Add a test for the parser");
    });
    await journey.you("second-dictation", "Right after, you dictate “and run it”", async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "recording", { keep: true });
      await herdr.key("space", "Control_L");
    });
    await journey.outcome("spaced", "The second text follows the first with a space between, not glued to it", async () => {
      await expect(herdr).toShowInTerminal(terminal, "> Add a test for the parser and run it");
      await expect(herdr).not.toShowInTerminal(terminal, "parserand");
      await expect(herdr).not.toShowInTerminal(terminal, "sent:");
    });
  });

  test("Cancel", async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key", "You press Ctrl+Space in the agent's pane", { branch: "key" }, () => herdr.key("space", "Control_L"));
    await recording(herdr, journey);
    await journey.you("click-cancel", "You click ×", { branch: "cancel" }, async () => {
      await clickMic(herdr, "left");
      // The step's picture waits for the discard, as the mic's "Discarded" is brief.
      await expect(herdr).toShowInMod(mod, "Discarded", { keep: true });
    });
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

  test("Cold start", async ({ herdr, journey, earful }) => {
    await setUpNotRunning(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key-cold", "You press Ctrl+Space; Earful is not running yet", { branch: "not running" }, async () => {
      expect(existsSync(join(earful.env().XDG_RUNTIME_DIR!, "earful", "connection.json"))).toBe(false);
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "Starting", { keep: true });
    });
    await journey.check("starting", "The mic says “Starting”: Earful starts and opens the microphone; wait", async () => {
      await expect(herdr).toShowInMod(mod, "Starting");
    });
    await journey.service("recording-cold", "The microphone is open and audio flows: the mic grows into × · level meter · ■", async () => {
      earful.release("mic-open");
      await expect(herdr).toShowInMod(mod, "recording");
      expect(existsSync(join(earful.env().XDG_RUNTIME_DIR!, "earful", "connection.json"))).toBe(true);
    });
    await journey.you("press-key-again", "You speak, then press Ctrl+Space again", { branch: "key" }, () => herdr.key("space", "Control_L"));
    await inserted(herdr, journey, terminal);
  });

  test("Cancel while transcribing", async ({ herdr, journey, earful }) => {
    await startSlowEarful(earful);
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key", "You press Ctrl+Space in the agent's pane", { branch: "key" }, () => herdr.key("space", "Control_L"));
    await recording(herdr, journey);
    await transcribing(herdr, journey);
    await journey.you("click-cancel-transcribing", "You point at the mic and click ×", { branch: "changed mind" }, async () => {
      await clickHoverCancel(herdr);
      // The step's picture waits for the discard, as the mic's "Discarded" is brief.
      await expect(herdr).toShowInMod(mod, "Discarded", { keep: true });
    });
    await journey.outcome("discarded-transcribing", "The mic says Discarded; nothing is typed and nothing is notified", async () => {
      await expect(herdr).toShowInMod(mod, "Discarded");
      await expect(herdr).not.toShowInTerminal(terminal, "Add a test");
      await expect(herdr).toShowNoNotes();
    });
  });

  test("Switch panes while transcribing", async ({ herdr, journey, earful }) => {
    await startSlowEarful(earful);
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
    await transcribing(herdr, journey, "press-key-finish-first", "transcribing-first");
    await journey.you("focus-api-transcribing", "You click into “api” while it transcribes", { branch: "meanwhile" }, async () => {
      await herdr.do("pane.focus", { terminal: second });
      await expect(herdr).toShowInMod(mod, "Transcribing", { keep: true });
    });
    await journey.outcome("start-pane-inserted", "The text lands in the first agent, where you started; api's input stays empty", async () => {
      earful.release("transcribed");
      await expect(herdr).toShowInMod(mod, "inserted");
      await expect(herdr).toShowInTerminal(first, `> ${text}`);
      await expect(herdr).not.toShowInTerminal(second, text);
      await expect(herdr).not.toShowInTerminal(second, "sent:");
    });
  });
});
