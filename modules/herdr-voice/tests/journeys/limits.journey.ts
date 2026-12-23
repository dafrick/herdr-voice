// Journey J1.5 "Time limit, key in another pane, settings" (add-voice-dictation tasks 10.5, 10.6, 7.9; herdr-app-ui
// spec "Last 30 seconds", "Busy states", "Result and settings popup", "Choosing a microphone", "Keyboard toggle").
// Earful in test mode with a tone as the microphone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, waitMs } from "../../../../scripts/journeys/journey.ts";
import type { Earful } from "../../../../scripts/journeys/journey.ts";
import type { Herdr, Journey } from "../../../../scripts/journeys/journey.ts";
import { agentReady, clickMic, expectNoDialog, floatBounds, mod, openAgent, options, popup } from "./helpers.ts";

test.use({ journeyOptions: options });

/**
 * Earful with a tone as the microphone. `gated` holds states for the path to release (`earful.release`): the
 * transcription until "transcribed", the microphone's opening until "mic-open". `device` names the microphone.
 */
async function start(earful: Earful, text: string, gated: { transcribing?: boolean; opening?: boolean; device?: string } = {}) {
  await earful.start({
    audio: { source: "wav", path: earful.writeTone(120), ...(gated.device ? { device: gated.device } : {}) },
    ...(gated.opening ? { open_until: "mic-open" } : {}),
    transcripts: [{ result: "text", text, delay_ms: 300, ...(gated.transcribing ? { until: "transcribed" } : {}) }],
  });
}

/** Two agents side by side, the first focused; returns their terminals. */
async function twoAgents(herdr: Herdr, journey: Journey): Promise<[string, string]> {
  const first = await agentReady(herdr, journey);
  let second = "";
  await journey.note("second-pane", "A second agent, “api”, runs beside it", async () => {
    second = await openAgent(herdr, { title: "api", place: "right" });
    await herdr.do("pane.focus", { terminal: first });
  });
  return [first, second];
}

/** Records for the first agent, then presses the key in api: Busy. */
async function busyInApi(herdr: Herdr, journey: Journey, second: string) {
  await journey.you("press-key-first", "You press Ctrl+Space in the first agent's pane", () => herdr.key("space", "Control_L"));
  await journey.check("recording-first", "The mic records for the first agent", async () => {
    await expect(herdr).toShowInMod(mod, "recording");
  });
  await journey.you("focus-api", "You click into “api” and press Ctrl+Space", { branch: "other pane" }, async () => {
    await herdr.do("pane.focus", { terminal: second });
    await herdr.key("space", "Control_L");
  });
  await journey.outcome("busy", "The mic says “Busy · in agent” with ×, and keeps recording for the first agent", async () => {
    await expect(herdr).toShowInMod(mod, "Busy · in agent", { keep: true });
  });
}

test.describe("J1.5 Time limit, key in another pane, settings", () => {
  test("Time limit", async ({ herdr, journey, earful }) => {
    // A 32-second limit, so the last 30 seconds start at once.
    earful.writeConfig("limit_s = 32\n");
    await start(earful, "Stopped at the limit");
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key-limit", "You press Ctrl+Space and keep talking", async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "countdown", { keep: true });
    });
    await journey.check("countdown", "In the last 30 seconds the mic counts down in the warning colour", async () => {
      await expect(herdr).toShowInMod(mod, "countdown");
    });
    await journey.service("limit", "The limit is reached", { branch: "limit" }, async () => {
      await expect(herdr).toShowInMod(mod, "inserted", { timeout: 2 * waitMs, keep: true });
    });
    await journey.outcome("limit-inserted", "Earful finished at the limit: the text is in the agent's input", async () => {
      await expect(herdr).toShowInTerminal(terminal, "> Stopped at the limit");
      await expect(herdr).toShowInMod(mod, "inserted");
    });
  });

  test("Key in another pane", async ({ herdr, journey, earful }) => {
    await start(earful, "Only for the first pane");
    const [first, second] = await twoAgents(herdr, journey);
    await busyInApi(herdr, journey, second);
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

  test("Busy, then ×", async ({ herdr, journey, earful }) => {
    await start(earful, "Only for the first pane");
    const [first, second] = await twoAgents(herdr, journey);
    await busyInApi(herdr, journey, second);
    await journey.you("click-cancel-busy", "You click × on “Busy · in agent”", { branch: "×" }, async () => {
      await clickMic(herdr, "right");
      // The step's picture waits for the discard, as the mic's "Discarded" is brief.
      await expect(herdr).toShowInMod(mod, "Discarded", { keep: true });
    });
    await journey.outcome("busy-discarded", "The first agent's dictation is discarded: the mic says Discarded, nothing is typed anywhere", async () => {
      await expect(herdr).toShowInMod(mod, "Discarded");
      await expect(herdr).not.toShowInTerminal(first, "Only for the first pane");
      await expect(herdr).not.toShowInTerminal(second, "Only for the first pane");
      await expect(herdr).toShowNoNotes();
    });
  });

  test("Key in another pane while transcribing", async ({ herdr, journey, earful }) => {
    // Transcription ends only when the path releases it, so the key can be pressed in api, and Busy closed, meanwhile.
    await start(earful, "Only for the first pane", { transcribing: true });
    const [first, second] = await twoAgents(herdr, journey);
    await journey.you("press-key-first", "You press Ctrl+Space in the first agent's pane", () => herdr.key("space", "Control_L"));
    await journey.check("recording-first", "The mic records for the first agent", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("finish-first", "You speak, then press Ctrl+Space again", { branch: "only transcribing" }, async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "Transcribing", { keep: true });
    });
    await journey.check("transcribing-first", "The mic shrinks to a spinner and “Transcribing”", async () => {
      await expect(herdr).toShowInMod(mod, "Transcribing");
    });
    await journey.you("focus-api-transcribing", "You click into “api” and press Ctrl+Space", async () => {
      await herdr.do("pane.focus", { terminal: second });
      await herdr.key("space", "Control_L");
    });
    await journey.outcome("busy-transcribing", "The mic says “Busy · in agent”: nothing starts in api while the first one transcribes", async () => {
      await expect(herdr).toShowInMod(mod, "Busy · in agent", { keep: true });
    });
    await journey.you("dismiss-busy", "You click × on “Busy · in agent”", () => clickMic(herdr, "right"));
    await journey.check("busy-dismissed", "× only closes the message: the first agent's text is still being transcribed", async () => {
      await expect(herdr).toShowInMod(mod, "Transcribing");
    });
    await journey.outcome("first-inserted-late", "The text lands in the first agent; api's input stays empty", async () => {
      earful.release("transcribed");
      await expect(herdr).toShowInMod(mod, "inserted");
      await expect(herdr).toShowInTerminal(first, "> Only for the first pane");
      await expect(herdr).not.toShowInTerminal(second, "Only for the first pane");
    });
  });

  test("Key in another pane while starting", async ({ herdr, journey, earful }) => {
    // Opening the microphone takes 4 s, so the key can be pressed in api while the mic still says Starting.
    // The microphone opens only when the path releases it, so the key can be pressed in api while it says Starting.
    await start(earful, "Only for the first pane", { opening: true });
    const [first, second] = await twoAgents(herdr, journey);
    await journey.you("press-key-first-slow", "You press Ctrl+Space in the first agent's pane", async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "Starting", { keep: true });
    });
    await journey.check("starting-first", "The mic says “Starting”: the microphone is still opening", async () => {
      await expect(herdr).toShowInMod(mod, "Starting");
    });
    await journey.you("focus-api-starting", "You click into “api” and press Ctrl+Space", { branch: "still starting" }, async () => {
      await herdr.do("pane.focus", { terminal: second });
      await herdr.key("space", "Control_L");
      // The cancel takes effect once the microphone has opened; the screenshot waits for it.
      earful.release("mic-open");
      await expect(herdr).toShowInMod(mod, "Discarded", { keep: true });
    });
    await journey.outcome("starting-cancelled", "Nothing was said yet, so the dictation is cancelled: Discarded, nothing typed anywhere", async () => {
      await expect(herdr).toShowInMod(mod, "Discarded");
      await expect(herdr).not.toShowInTerminal(first, "Only for the first pane");
      await expect(herdr).not.toShowInTerminal(second, "Only for the first pane");
    });
  });

  test("Settings locked while recording", async ({ herdr, journey, earful }) => {
    // The popup lists the microphones by name; unnamed, the tone's is `file:` and its temporary path, which differs
    // on every run.
    await start(earful, "Settings wait", { device: "Built-in Microphone" });
    await agentReady(herdr, journey);
    await journey.you("press-key", "You press Ctrl+Space and keep talking", () => herdr.key("space", "Control_L"));
    await journey.you("open-settings", "You right-click the mic", { branch: "settings" }, async () => {
      const [x, y, w, h] = await floatBounds(herdr);
      await herdr.click(Math.round(x + w / 2), Math.round(y + h / 2), 3);
    });
    await journey.outcome("locked", "The popup's Save is disabled: settings apply once the dictation ends. The microphone list tests no microphone meanwhile", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Save disabled");
      await expect(herdr).toShowInMod(popup, "Levels show once the dictation ends");
      await expect(herdr).toShowInMod(popup, "levels:none");
    });
    await journey.you("press-k-locked", "You press K to change the toggle key", () => herdr.key("k"));
    await journey.check("key-locked", "The toggle key can't change during the dictation either: the popup says so above the lock note", async () => {
      await expect(herdr).toShowInMod(popup, "Change disabled");
      await expect(herdr).toShowInMod(popup, "The toggle key can change once the dictation ends");
      await expect(herdr).toShowInMod(popup, "Settings apply once the dictation ends");
      await expect(herdr).not.toShowInMod(popup, "Use Ctrl+Alt+Space");
    });
    await journey.you("finish-from-key", "You press Ctrl+Space to finish", () => herdr.key("space", "Control_L"));
    await journey.outcome("unlocked", "With the dictation done, settings can change again and the microphone list offers “Listen again”", async () => {
      await expect(herdr).toShowInMod(popup, "Save (nothing unsaved)");
      await expect(herdr).toShowInMod(popup, "Listen again");
    });
    await journey.you("listen-again", "You press L: “Listen again”", () => herdr.key("l"));
    await journey.outcome("listening", "The microphones show their live levels", async () => {
      await expect(herdr).toShowInMod(popup, "levels:live");
      await expect(herdr).toShowInMod(popup, "heard:Built-in Microphone");
      await expect(herdr).not.toShowInMod(popup, "Listen again");
    });
  });

  test("Change the key", async ({ herdr, journey, earful }) => {
    await start(earful, "With the new key", { device: "Built-in Microphone" });
    const terminal = await agentReady(herdr, journey);
    await journey.you("open-settings-idle", "You right-click the mic", { branch: "change the key" }, async () => {
      const [x, y, w, h] = await floatBounds(herdr);
      await herdr.click(Math.round(x + w / 2), Math.round(y + h / 2), 3);
    });
    await journey.check("settings-key", "The popup shows the toggle key, Ctrl+Space", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Toggle key: Ctrl+Space");
    });
    await journey.you("change-key", "You press K: “Change” the toggle key", () => herdr.key("k"));
    await journey.check("free-keys", "The popup offers the keys nothing else uses", async () => {
      await expect(herdr).toShowInMod(popup, "Use Ctrl+Alt+Space");
      await expect(herdr).toShowInMod(popup, "Use Alt+Shift+Space");
      await expect(herdr).toShowInMod(popup, "Use F8");
      await expect(herdr).toShowInMod(popup, "on:Use Ctrl+Alt+Space");
      // The microphone list closed for it.
      await expect(herdr).not.toShowInMod(popup, "device test running");
    });
    await journey.you("pick-key", "You press Enter: “Use Ctrl+Alt+Space”", () => herdr.key("Return"));
    await journey.outcome("key-changed", "Ctrl+Alt+Space toggles dictation now, and Ctrl+Space goes back to the terminal", async () => {
      await expect(herdr).toShowInMod(popup, "Toggle key: Ctrl+Alt+Space · Ctrl+Space goes back to the terminal");
      await expect(herdr).toShowInMod(popup, "Toggle key: Ctrl+Alt+Space");
      const keys = JSON.parse(readFileSync(join(herdr.home, "keys.json"), "utf8")) as { global: Record<string, string> };
      expect(keys.global["ctrl-alt-space"]).toBe("herdr-voice.toggle");
      expect(keys.global["ctrl-space"]).toBeUndefined();
    });
    await journey.you("old-key", "You close the popup with Esc and press Ctrl+Space in the agent's pane", async () => {
      await herdr.key("Escape");
      await expectNoDialog(herdr);
      await herdr.key("space", "Control_L");
    });
    await journey.check("old-key-ignored", "Ctrl+Space no longer dictates: it reaches the agent (shown as ^@) and the mic stays idle", async () => {
      // The key went to the program, not to herdr-voice.
      await expect(herdr).toShowInTerminal(terminal, "> ^@");
      await expect(herdr).toShowInMod(mod, "mic");
      await expect(herdr).not.toShowInMod(mod, "recording");
    });
    await journey.you("new-key", "You press Ctrl+Alt+Space", () => herdr.key("space", "Control_L", "Alt_L"));
    await journey.check("recording-new-key", "The mic records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("finish-new-key", "You press Ctrl+Alt+Space again", () => herdr.key("space", "Control_L", "Alt_L"));
    await journey.outcome("inserted-new-key", "The text is in the agent's input", async () => {
      await expect(herdr).toShowInTerminal(terminal, "> ^@With the new key");
      await expect(herdr).toShowInMod(mod, "inserted");
    });
  });
});
