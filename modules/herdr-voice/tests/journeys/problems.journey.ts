// Journey J1.4 "Microphone, model and service problems" (add-voice-dictation tasks 10.4, 10.6; herdr-app-ui spec
// "Starting state", "Discarded and no-microphone states", "Notifications in the control", "Choosing a microphone",
// "Mod uses only Earful's public interface"; Earful's dictation-session spec "Input device", scenario "Mic unplugged
// while recording"). Earful's test mode scripts the machine: no input device, a device that fails to open, no
// installed model, a model that fails, a speech engine that crashes, a service that dies while recording, a picked
// microphone that is missing, one that is unplugged, and a default microphone that hears nothing while a headset does.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import { earfulBinDir } from "../../../../scripts/journeys/lib/earful.ts";
import type { Earful, Herdr, Journey } from "../../../../scripts/journeys/journey.ts";
import { agentReady, clickMic, floatBounds, mod, options, popup, servicePid } from "./helpers.ts";

test.use({ journeyOptions: options });

async function press(herdr: Herdr, journey: Journey, id = "press-key") {
  await journey.you(id, "You press Ctrl+Space in the agent's pane", () => herdr.key("space", "Control_L"));
}

async function tone(earful: Earful) {
  return { source: "wav" as const, path: earful.writeTone() };
}

test.describe("J1.4 Microphone, model and service problems", () => {
  test("No microphone", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
    await earful.start({ audio: { source: "none" } });
    await agentReady(herdr, journey);
    await press(herdr, journey, "press-key-no-mic");
    await journey.outcome("no-mic", "The mic is crossed out: there is no input device; nothing records", async () => {
      await expect(herdr).toShowInMod(mod, "nomic");
      await expect(herdr).toShowNoNotes();
    });
    await journey.you("click-no-mic", "You click the crossed-out mic", () => clickMic(herdr));
    await journey.outcome("no-mic-note", "The mic says “No microphone found” with “Choose microphone”", async () => {
      await expect(herdr).toShowInMod(mod, "No microphone found");
      await expect(herdr).toShowInMod(mod, "Choose microphone");
    });
  });

  test("Microphone fails to open", async ({ herdr, journey, earful }) => {
    await earful.start({ audio: { source: "unavailable", device: "USB Mic" } });
    await agentReady(herdr, journey);
    await press(herdr, journey, "press-key-usb");
    await journey.outcome("mic-failed", "The mic says it couldn't use USB Mic, with “Choose microphone”", async () => {
      await expect(herdr).toShowInMod(mod, "Couldn't use USB Mic");
      await expect(herdr).toShowInMod(mod, "Choose microphone");
    });
  });

  test("No model", async ({ herdr, journey, earful }) => {
    const release = await earful.serveRelease();
    await earful.start({ audio: await tone(earful), models: release.models });
    await agentReady(herdr, journey);
    await press(herdr, journey, "press-key-no-model");
    await journey.outcome("no-model", "Nothing records: the mic says no speech model is installed, with “Set up”", async () => {
      await expect(herdr).toShowInMod(mod, "No speech model installed");
      await expect(herdr).toShowInMod(mod, "Set up");
    });
  });

  test("Transcription fails", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
    await earful.start({ audio: await tone(earful), transcripts: [{ result: "error", detail: "model crashed", delay_ms: 300 }] });
    await agentReady(herdr, journey);
    await press(herdr, journey);
    await journey.check("recording", "The mic grows into × · level meter · ■ and records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("press-key-again", "You speak, then press Ctrl+Space again", () => herdr.key("space", "Control_L"));
    await journey.outcome("model-failed", "The mic says it couldn't transcribe, with Show", async () => {
      await expect(herdr).toShowInMod(mod, "Couldn't transcribe");
      await expect(herdr).toShowInMod(mod, "Show");
    });
  });

  // What the popup says after the scripted worker's abort while it transcribes: Earful's detail, one plain sentence
  // (#243); what led to it is in Earful's log.
  const ENGINE_STOPPED = "The speech engine stopped unexpectedly.";

  test("The speech engine crashes", async ({ herdr, journey, earful }) => {
    // isolate-speech-engine design 10 and 12, task 6.2: the engine runs in a worker process of its own, which aborts
    // while it transcribes (the scripted worker's fault). Only that dictation fails: the service keeps running, and
    // the next dictation gets a new worker, which the released gate lets through.
    await earful.start({
      audio: await tone(earful),
      transcripts: [{ result: "text", text: "Works again", delay_ms: 300 }],
      worker: { faults: [{ at: "run", fault: "abort", unless: "engine-mended" }] },
    });
    const terminal = await agentReady(herdr, journey);
    const pid = servicePid(earful);
    if (!pid) throw new Error("no service runs");
    await press(herdr, journey);
    await journey.check("recording", "The mic grows into × · level meter · ■ and records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("finish-engine-crash", "You speak, then press Ctrl+Space again; the speech engine crashes while it transcribes", { branch: "speech engine crashes" }, () => herdr.key("space", "Control_L"));
    await journey.outcome("engine-crashed", "The mic says it couldn't transcribe, with Show; nothing is typed, and Earful still runs", async () => {
      // Kept: the next step clicks its Show.
      await expect(herdr).toShowInMod(mod, "Couldn't transcribe", { keep: true });
      await expect(herdr).toShowInMod(mod, "Show", { keep: true });
      await expect(herdr).not.toShowInTerminal(terminal, "sent:");
      // The worker really crashed (it says so before it aborts), and the service it ran under still runs.
      expect(earful.diagnostics()).toContain("test fault: abort at run");
      expect(earful.diagnostics()).toContain("the speech engine stopped: the channel closed");
      expect(servicePid(earful)).toBe(pid);
    });
    // #243: Show says what went wrong, in Earful's words.
    await journey.you("show-engine-crash", "You click Show", () => clickMic(herdr, "right"));
    await journey.outcome("engine-crash-detail", "The popup says why it couldn't transcribe: the speech engine stopped", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "What went wrong");
      await expect(herdr).toShowInMod(popup, "Couldn't transcribe");
      await expect(herdr).toShowInMod(popup, ENGINE_STOPPED);
      await expect(herdr).not.toShowInMod(popup, "Nothing dictated yet");
    });
    await journey.you("press-key-after-crash", "You press Esc, then Ctrl+Space", async () => {
      earful.release("engine-mended");
      await herdr.key("Escape");
      await herdr.key("space", "Control_L");
    });
    await journey.check("recording-after-crash", "The mic records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("finish-after-crash", "You speak, then press Ctrl+Space", () => herdr.key("space", "Control_L"));
    await journey.outcome("inserted-after-crash", "A new speech engine transcribes it: the text is in the agent's input", async () => {
      await expect(herdr).toShowInTerminal(terminal, "> Works again");
      await expect(herdr).toShowInMod(mod, "inserted");
      expect(servicePid(earful)).toBe(pid);
    });
  });

  test("Service stopped while recording", async ({ herdr, journey, earful }) => {
    await earful.start({ audio: await tone(earful), transcripts: [{ result: "text", text: "Not this", delay_ms: 300 }] });
    await agentReady(herdr, journey);
    await press(herdr, journey);
    await journey.check("recording", "The mic grows into × · level meter · ■ and records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.service("service-stopped", "Earful is stopped while you speak (pkill earful)", { branch: "service stopped" }, () => earful.terminate());
    await journey.outcome("lost-stopped", "The mic says the dictation was lost, not “Discarded”: you cancelled nothing", async () => {
      await expect(herdr).toShowInMod(mod, "Dictation lost · Earful stopped");
      await expect(herdr).not.toShowInMod(mod, "Discarded");
    });
  });

  test("Service stops while recording", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
    await earful.start({ audio: await tone(earful), transcripts: [{ result: "text", text: "Back again", delay_ms: 300 }] });
    const terminal = await agentReady(herdr, journey);
    await press(herdr, journey);
    await journey.check("recording", "The mic grows into × · level meter · ■ and records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.service("service-dies", "Earful dies while you speak", { branch: "service dies" }, () => earful.kill());
    await journey.outcome("lost", "The mic says the dictation was lost", async () => {
      await expect(herdr).toShowInMod(mod, "Dictation lost · Earful stopped");
    });
    await journey.you("press-key-restart", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
    await journey.check("recording-again", "The mod starts Earful again and records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("finish-restarted", "You speak, then press Ctrl+Space", () => herdr.key("space", "Control_L"));
    await journey.outcome("inserted-again", "The text is in the agent's input", async () => {
      await expect(herdr).toShowInTerminal(terminal, "> Back again");
      await expect(herdr).toShowInMod(mod, "inserted");
    });
  });

  test("Picked microphone missing", async ({ herdr, journey, earful }) => {
    // The setting names a USB mic that is not plugged in; the machine has only its built-in microphone.
    earful.writeConfig('device = "USB Mic"\n');
    await earful.start({ devices: [{ name: "Built-in Microphone", default: true, level: 0.4 }], transcripts: [{ result: "text", text: "From the built-in one", delay_ms: 300 }] });
    const terminal = await agentReady(herdr, journey);
    await press(herdr, journey, "press-key-missing");
    await journey.check("recording-default", "The mic records, from the system default", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.you("press-key-again-missing", "You speak, then press Ctrl+Space again", { branch: "picked mic missing" }, () => herdr.key("space", "Control_L"));
    await journey.outcome("using-default", "The text is in the agent's input; the mic notes “Using Built-in Microphone” with Change", async () => {
      await expect(herdr).toShowInTerminal(terminal, "> From the built-in one");
      await expect(herdr).toShowInMod(mod, "Using Built-in Microphone", { keep: true });
      await expect(herdr).toShowInMod(mod, "Change", { keep: true });
      await expect(herdr).toShowNoNotes();
    });
    await journey.you("click-change", "You click Change", () => clickMic(herdr, "right"));
    await journey.outcome("change-list", "The popup opens at the microphone list, with the built-in microphone's live level", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "levels:live");
      await expect(herdr).toShowInMod(popup, "heard:Built-in Microphone");
    });
  });

  test("Microphone unplugged before you spoke", async ({ herdr, journey, earful }) => {
    // A second from "USB Mic", then silence until the path unplugs it (the gate "unplugged"); nothing was said, so the
    // transcription hears no speech. Held by the gate, the loss never comes before the step that shows it (#72).
    await earful.start({
      audio: { source: "wav", path: earful.writeTone(1), at_end: "lost", device: "USB Mic", until: "unplugged" },
      transcripts: [{ result: "no_speech", delay_ms: 300 }],
    });
    const terminal = await agentReady(herdr, journey);
    await journey.you("press-key-lost-early", "You press Ctrl+Space in the agent's pane", async () => {
      await herdr.key("space", "Control_L");
      // The step's picture waits for the recording, so it never shows Starting or the lost microphone by turns.
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.service("unplugged-early", "The USB mic is unplugged before you say anything", { branch: "mic lost before speech" }, async () => {
      earful.release("unplugged");
      await expect(herdr).toShowInMod(mod, "Lost the microphone", { keep: true });
    });
    await journey.outcome("lost-early", "The mic says “Lost the microphone” with “Choose microphone”, not “Didn't hear anything”", async () => {
      await expect(herdr).toShowInMod(mod, "Lost the microphone");
      await expect(herdr).toShowInMod(mod, "Choose microphone");
      await expect(herdr).not.toShowInMod(mod, "Didn't hear anything");
      await expect(herdr).not.toShowInTerminal(terminal, "sent:");
    });
  });

  test("Microphone unplugged while recording", async ({ herdr, journey, earful }) => {
    // Twelve seconds of speech from "USB Mic", then it is unplugged; transcription ends only when the path releases
    // the gate "transcribed", so that moment shows.
    await earful.start({
      audio: { source: "wav", path: earful.writeTone(12), at_end: "lost", device: "USB Mic" },
      transcripts: [{ result: "text", text: "What it heard", until: "transcribed" }],
    });
    const terminal = await agentReady(herdr, journey);
    await press(herdr, journey, "press-key-unplug");
    await journey.check("recording-usb", "The mic records from the USB mic", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
    });
    await journey.service("unplugged", "You unplug the USB mic while you speak: Earful stops recording and transcribes what it heard", { branch: "mic unplugged" }, async () => {
      await expect(herdr).toShowInMod(mod, "Transcribing", { keep: true });
    });
    await journey.check("transcribing-unplugged", "The mic shrinks to “Transcribing”", async () => {
      await expect(herdr).toShowInMod(mod, "Transcribing");
    });
    await journey.outcome("delivered-mic-lost", "The text is pasted; the mic shows the check mark only, no note (the outcome notes the lost mic)", async () => {
      earful.release("transcribed");
      await expect(herdr).toShowInMod(mod, "inserted");
      await expect(herdr).toShowInTerminal(terminal, "> What it heard");
      await expect(herdr).toShowNoNotes();
      const last = JSON.parse(spawnSync(join(earfulBinDir(), "earful"), ["last", "--json"], { env: earful.env(), encoding: "utf8" }).stdout) as {
        outcome: { code: string; notes: { code: string }[] };
      };
      expect(last.outcome.code).toBe("inserted");
      expect(last.outcome.notes.map((n) => n.code)).toContain("mic_lost");
    });
  });

  test("Choose another microphone", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
    // The default microphone hears nothing; a USB headset does.
    await earful.start({
      devices: [
        { name: "Built-in Microphone", default: true, level: 0 },
        { name: "USB Headset", level: 0.6 },
      ],
      transcripts: [{ result: "text", text: "Through the headset", delay_ms: 300 }],
    });
    const terminal = await agentReady(herdr, journey);
    await journey.you("right-click-mic", "You right-click the mic", { branch: "choose microphone" }, async () => {
      const [x, y, w, h] = await floatBounds(herdr);
      await herdr.click(Math.round(x + w / 2), Math.round(y + h / 2), 3);
    });
    await journey.outcome("mic-list", "The popup lists the microphones with live levels: the headset's bars move, the built-in microphone's stay flat", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "levels:live");
      await expect(herdr).toShowInMod(popup, "device test running");
      await expect(herdr).toShowInMod(popup, "System default (Built-in Microphone)");
      await expect(herdr).toShowInMod(popup, "on:system");
      await expect(herdr).toShowInMod(popup, "heard:USB Headset");
      await expect(herdr).not.toShowInMod(popup, "heard:Built-in Microphone");
    });
    await journey.you("down-to-headset", "You press ↓ twice, from the current microphone to USB Headset", async () => {
      for (let i = 0; i < 2; i++) await herdr.key("Down");
      await expect(herdr).toShowInMod(popup, "on:USB Headset");
    });
    await journey.you("pick-headset", "You press Enter", () => herdr.key("Return"));
    await journey.outcome("headset-saved", "The headset is saved at once: “Saved · applies to the next dictation”; the list closes and its test stops", async () => {
      await expect(herdr).toShowInMod(popup, "Saved · applies to the next dictation");
      await expect(herdr).toShowInMod(popup, "microphone:USB Headset");
      await expect(herdr).not.toShowInMod(popup, "device test running");
      await expect(herdr).not.toShowInMod(popup, "System default (Built-in Microphone)");
    });
    await journey.you("close-and-dictate", "You press Esc, then Ctrl+Space, and speak", async () => {
      await herdr.key("Escape");
      await herdr.key("space", "Control_L");
    });
    await journey.check("recording-headset", "The mic records, from the headset", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
      const status = JSON.parse(spawnSync(join(earfulBinDir(), "earful"), ["status", "--json"], { env: earful.env(), encoding: "utf8" }).stdout) as {
        state: { sessions: { device: string }[] };
      };
      expect(status.state.sessions.map((x) => x.device)).toEqual(["USB Headset"]);
    });
    await journey.you("finish-headset", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
    await journey.outcome("inserted-headset", "The text is in the agent's input", async () => {
      await expect(herdr).toShowInTerminal(terminal, "> Through the headset");
      await expect(herdr).toShowInMod(mod, "inserted");
    });
  });
});
