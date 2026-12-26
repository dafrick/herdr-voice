// Journey J1.3 "When it can't paste as is" (add-voice-dictation task 10.3; herdr-app-ui spec "Notifications in
// the control", text-delivery spec, ADR 0012): the text lands where it should, or the person is told where it went.
// Paths: pasted as one line (always-join-lines), no speech, the pane closed ("Copied to clipboard", then Insert elsewhere),
// no clipboard either ("Couldn't copy · text kept", then Show), and line breaks joined for a program without
// bracketed paste.
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr, Journey, Script } from "../../../../scripts/journeys/journey.ts";
import { agentReady, clickMic, expectNoDialog, mod, openAgent, options } from "./helpers.ts";

/** The hidden copy "Skip, use the key" places: it draws nothing, so messages come as herdr notifications. */
const keyOnly = { ...options, floating: { main: [{ id: "herdr-voice-mic", content: { mod, props: { journey: true, hidden: true } }, edge: "bottom", align: "end" }] } };

test.use({ journeyOptions: options });

const lines = "Rename the config loader\nthen run the tests";

async function startEarful(earful: Earful, script: Script = {}) {
  await earful.start({
    audio: { source: "wav", path: earful.writeTone() },
    transcripts: [{ result: "text", text: lines, delay_ms: 400 }],
    clipboard: { to: "file", path: "clipboard.txt" },
    ...script,
  });
}

async function record(herdr: Herdr, journey: Journey) {
  await journey.you("press-key", "You press Ctrl+Space in the agent's pane", () => herdr.key("space", "Control_L"));
  await journey.check("recording", "The mic grows into × · level meter · ■ and records", async () => {
    await expect(herdr).toShowInMod(mod, "recording");
  });
}

/**
 * The pane closes while recording, then the person finishes with the key. `clipboard` says whether Earful has a
 * clipboard; what the finish shows differs, so it is a step of its own on each branch.
 */
async function closePane(herdr: Herdr, journey: Journey, terminal: string, clipboard: boolean) {
  await journey.you("close-pane", "The agent's pane closes while you speak", { branch: "pane closed" }, () => herdr.do("terminal.kill", { terminal }));
  await journey.you(
    clipboard ? "finish-elsewhere" : "finish-no-clipboard",
    clipboard ? "You press Ctrl+Space to finish" : "You press Ctrl+Space to finish, on a desktop without a clipboard",
    { branch: clipboard ? "clipboard" : "no clipboard" },
    () => herdr.key("space", "Control_L"),
  );
}

test.describe("J1.3 When it can't paste as is", () => {
  test("Pasted", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    const terminal = await agentReady(herdr, journey);
    await record(herdr, journey);
    await journey.you("finish", "You speak two sentences, then press Ctrl+Space again", { branch: "pane open" }, () => herdr.key("space", "Control_L"));
    await journey.outcome("pasted", "Both sentences are in the agent's input as one line in one paste, nothing sent; the mic says “Joined into one line”", async () => {
      await expect(herdr).toShowInMod(mod, "Joined into one line");
      await expect(herdr).toShowInTerminal(terminal, "> Rename the config loader then run the tests");
      await expect(herdr).not.toShowInTerminal(terminal, "sent:");
      await expect(herdr).toShowNoNotes();
    });
  });

  test("No speech", async ({ herdr, journey, earful }) => {
    await startEarful(earful, { audio: { source: "silence" }, transcripts: [{ result: "no_speech", delay_ms: 400 }] });
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key-silent", "You press Ctrl+Space in the agent's pane and say nothing", () => herdr.key("space", "Control_L"));
    await journey.check("recording-silent", "The mic records; the meter stays flat in silence", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("finish-silent", "You say nothing, then press Ctrl+Space again", { branch: "no speech" }, () => herdr.key("space", "Control_L"));
    await journey.outcome("no-speech", "The mic says “Didn't hear anything”; nothing is typed", async () => {
      await expect(herdr).toShowInMod(mod, "Didn't hear anything");
      await expect(herdr).not.toShowInTerminal(terminal, "Rename");
    });
  });

  test("Pane closed", async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    const terminal = await agentReady(herdr, journey);
    await record(herdr, journey);
    await closePane(herdr, journey, terminal, true);
    await journey.outcome("copied", "The mic warns “Copied to clipboard” with Insert; the text is on the clipboard", async () => {
      // Kept shown for the next steps: the note stays while the person acts on it (longer while hovered).
      await expect(herdr).toShowInMod(mod, "Copied to clipboard", { keep: true });
      await expect(herdr).toShowInMod(mod, "Insert", { keep: true });
      expect(earful.clipboard()).toBe(lines);
    });
    let other = "";
    await journey.you("open-other", "You open another agent", { branch: "insert" }, async () => {
      other = await openAgent(herdr);
    });
    await journey.you("click-insert", "You click Insert on the mic's warning", () => clickMic(herdr, "right"));
    await journey.outcome("inserted-elsewhere", "The text is in the new agent's input as one line, not sent; the mic says “Joined into one line”", async () => {
      await expect(herdr).toShowInTerminal(other, "> Rename the config loader then run the tests");
      await expect(herdr).not.toShowInTerminal(other, "sent:");
      await expect(herdr).toShowInMod(mod, "Joined into one line");
    });
  });

  test("No clipboard", async ({ herdr, journey, earful }) => {
    await startEarful(earful, { clipboard: { to: "unavailable" } });
    const terminal = await agentReady(herdr, journey);
    await record(herdr, journey);
    await closePane(herdr, journey, terminal, false);
    await journey.outcome("kept", "No clipboard either: the mic warns “Couldn't copy · text kept” with Show", async () => {
      await expect(herdr).toShowInMod(mod, "Couldn't copy · text kept", { keep: true });
      await expect(herdr).toShowInMod(mod, "Show", { keep: true });
    });
    await journey.you("click-show", "You click Show", { branch: "show" }, () => clickMic(herdr, "right"));
    await journey.outcome("popup", "The popup shows the kept text, why it was kept, Copy and Insert again", async () => {
      await expect(herdr).toShowOverlay(mod);
      const popup = `${mod}/popup`;
      await expect(herdr).toShowInMod(popup, `result:${lines}`, { keep: true });
      await expect(herdr).toShowInMod(popup, "Kept here: its pane had closed, and there was no clipboard", { keep: true });
      await expect(herdr).toShowInMod(popup, "Copy", { keep: true });
      await expect(herdr).toShowInMod(popup, "Insert again", { keep: true });
    });
  });

  test.describe("after setup", () => {
    test.use({ journeyOptions: { ...options, shared: { "herdr-voice.setup-done": true } } });

    test("Insert again after the pane closed", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
      await startEarful(earful, { clipboard: { to: "unavailable" } });
      const terminal = await agentReady(herdr, journey);
      await record(herdr, journey);
      await closePane(herdr, journey, terminal, false);
      await journey.you("show-kept", "The mic says “Couldn't copy · text kept”; you click Show", { branch: "insert again" }, async () => {
        await expect(herdr).toShowInMod(mod, "Couldn't copy · text kept", { keep: true });
        await clickMic(herdr, "right");
        await expect(herdr).toShowOverlay(mod);
        await expect(herdr).toShowInMod(`${mod}/popup`, "Insert again", { keep: true });
        await new Promise((r) => setTimeout(r, 500));
      });
      await journey.you("insert-nowhere", "You press I: “Insert again”, with no terminal focused", async () => {
        await herdr.key("i");
        // The step's picture waits for the answer, so it never shows the popup before or after it by turns.
        await expect(herdr).toShowInMod(`${mod}/popup`, "Focus a terminal, then Insert again", { keep: true });
      });
      await journey.outcome("focus-first", "The popup says “Focus a terminal, then Insert again”; the text stays", async () => {
        await expect(herdr).toShowInMod(`${mod}/popup`, "Focus a terminal, then Insert again");
        await expect(herdr).toShowInMod(`${mod}/popup`, `result:${lines}`);
      });
      let other = "";
      await journey.you("open-other-popup", "You open another agent, then the settings from the palette", async () => {
        await herdr.key("Escape");
        await expectNoDialog(herdr);
        other = await openAgent(herdr);
        await herdr.do(`${mod}.popup`);
        await expect(herdr).toShowOverlay(mod);
        await expect(herdr).toShowInMod(`${mod}/popup`, "Insert again", { keep: true });
        await new Promise((r) => setTimeout(r, 500));
      });
      await journey.you("insert-focused", "You press I: “Insert again”", async () => {
        await herdr.key("i");
        await expect(herdr).toShowInMod(`${mod}/popup`, "Inserted ✓", { keep: true });
      });
      await journey.outcome("inserted-focused", "The text is in the focused agent's input, not sent; the button says “Inserted ✓”", async () => {
        await expect(herdr).toShowInTerminal(other, "> Rename the config loader then run the tests");
        await expect(herdr).not.toShowInTerminal(other, "sent:");
        await expect(herdr).toShowInMod(`${mod}/popup`, "Inserted ✓");
        // "Inserted ✓" shows even when the step after the insert failed (review of #60): the footer must be clear.
        await expect(herdr).not.toShowInMod(`${mod}/popup`, "Couldn't insert");
      });
    });
  });

  test("Line breaks joined", async ({ herdr, journey, earful }) => {
    await startEarful(earful);
    const terminal = await agentReady(herdr, journey, { paste: false });
    await journey.you("press-key-no-paste", "You press Ctrl+Space in its pane", () => herdr.key("space", "Control_L"));
    await journey.check("recording-no-paste", "The mic grows into × · level meter · ■ and records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("finish-no-paste", "You speak two sentences, then press Ctrl+Space again", () => herdr.key("space", "Control_L"));
    await journey.outcome("joined", "The text is typed as one line, never as Enter; the mic says “Joined into one line”", async () => {
      await expect(herdr).toShowInMod(mod, "Joined into one line");
      await expect(herdr).toShowNoNotes();
      await expect(herdr).toShowInTerminal(terminal, "> Rename the config loader then run the tests");
      await expect(herdr).not.toShowInTerminal(terminal, "sent:");
    });
  });

  test.describe("without the mic on screen", () => {
    test.use({ journeyOptions: keyOnly });

    test("Mic not on screen", async ({ herdr, journey, earful }) => {
      await startEarful(earful);
      let terminal = "";
      await journey.note("start-key-only", "An agent runs; you skipped the mic, so only the key dictates", async () => {
        terminal = await openAgent(herdr);
      });
      await journey.check("no-mic-shown", "No mic is drawn; a hidden copy answers the key", async () => {
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
        await expect(herdr).toShowInMod(mod, "nothing");
      });
      await journey.you("press-key-key-only", "You press Ctrl+Space in the agent's pane", () => herdr.key("space", "Control_L"));
      await journey.check("recording-key-only", "The control appears at the mic's spot while it records", async () => {
        await expect(herdr).toShowInMod(mod, "recording");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
      });
      await journey.you("close-pane-key-only", "The agent's pane closes while you speak", { branch: "mic not on screen" }, () => herdr.do("terminal.kill", { terminal }));
      await journey.you("finish-key-only", "You press Ctrl+Space to finish", () => herdr.key("space", "Control_L"));
      await journey.outcome("copied-note", "The control says “Copied to clipboard”, as the mic would; no herdr notification; the text is on the clipboard", async () => {
        await expect(herdr).toShowInMod(mod, "Copied to clipboard");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
        await expect(herdr).toShowNoNotes();
        expect(earful.clipboard()).toBe(lines);
      });
      await journey.check("gone-again", "Once the message ends, the control disappears again", async () => {
        await expect(herdr).toShowInMod(mod, "nothing");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
      });
    });
  });
});
