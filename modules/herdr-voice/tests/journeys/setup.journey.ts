// Journey J1.2 "Install, first run and practice" (add-voice-dictation task 10.2; herdr-app-ui spec "Earful setup",
// "One-click Earful install", "Keyboard toggle", "Mod places the mic on request", "Guided first dictation"). The mod
// is installed but not placed; setup opens from the palette. Earful runs in test mode: on PATH, or installed by
// setup from a release made of the test-mode build and served by a local fixture server (never a real release),
// with a model catalogue served the same way (the test-script format, documented on `Script` in Earful's script.rs).
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, waitMs } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr, Journey, Release, Script } from "../../../../scripts/journeys/journey.ts";
import { OLD_EARFUL, breakScript, clickMic, expectEmptySlot, expectSlot, floatBounds, mod, newService, openAgent, openSetup, options, popup, pressMessageButton, serviceRunning, startInstalled, stopService, writeLock } from "./helpers.ts";

const sentence = "Open the settings file and add a test for the parser.";
/** What setup's window says before the practice, with the mic on screen and with the key alone. */
const pressOrClick = "Press Ctrl+Space or click the mic, then read aloud:";
const pressKey = "Press Ctrl+Space, then read aloud:";
/** Why setup installs Earful (owner feedback on rc.1). */
const why = "Earful, a separate local service, turns your speech into text on this machine. No audio leaves it.";

/** Two microphones: the default hears nothing (muted, or not the one in use), the headset hears you. */
const twoMics = [
  { name: "Built-in Microphone", default: true, level: 0 },
  { name: "USB Headset", level: 0.6 },
];

/**
 * The script of a path: the release's models (`installed` already in the models folder), and what is said.
 * `devices` replaces the audio with named microphones; `brokenModel` makes the download of `base` fail; `slow` holds
 * the microphone's opening until "mic-open", and the second transcription (the first is practice) until "transcribed".
 */
async function prepare(
  earful: Earful,
  { installed = true, silent = false, badChecksum = false, devices, brokenModel = false, slow = false }: { installed?: boolean; silent?: boolean; badChecksum?: boolean; devices?: Script["devices"]; brokenModel?: boolean; slow?: boolean } = {},
): Promise<Release> {
  const release = await earful.serveRelease({ badChecksum });
  const models = brokenModel ? release.models.map((m) => (m.id === "base" ? { ...m, url: `${release.base}/models/missing.bin` } : m)) : release.models;
  earful.script({
    models,
    ...(devices ? { devices } : { audio: silent ? { source: "silence" as const } : { source: "wav" as const, path: earful.writeTone() } }),
    // `slow`: Starting and Transcribing last until the journey releases them.
    transcripts: [{ result: "text", text: sentence, delay_ms: 300 }, ...(slow ? [{ result: "text" as const, text: sentence, until: "transcribed" }] : [])],
    ...(slow ? { open_until: "mic-open" } : {}),
  });
  if (installed) for (const m of release.models.filter((m) => m.id === "base" || m.vad)) earful.installModel(m);
  return release;
}

test.describe("J1.2 Install, first run and practice", () => {
  test.describe("with Earful on PATH", () => {
    test.use({ journeyOptions: { earful: true, mergeKeys: false } });

    test("Earful on PATH reused, practice heard", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
      const release = await prepare(earful);
      let terminal = "";
      await journey.note("start-path", "An agent runs; herdr-voice is installed but not placed; Earful is on PATH", async () => {
        terminal = await openAgent(herdr);
      });
      await openSetup(herdr, journey, "choose-setup-path", "Earful on PATH", "open-palette-agent");
      await journey.check("found", "Setup uses the Earful on PATH and the installed model, and asks for the key", async () => {
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`);
        // Nothing was installed: the Earful on PATH is used as it is.
        expect(existsSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current"))).toBe(false);
        await expect(herdr).toShowInMod(popup, "Speech model: base");
        await expect(herdr).toShowInMod(popup, "step:key");
        // Every free key is offered, Ctrl+Space suggested and picked.
        await expect(herdr).toShowInMod(popup, "Ctrl+Space · suggested");
        await expect(herdr).toShowInMod(popup, "F8");
        await expect(herdr).toShowInMod(popup, "Use Ctrl+Space");
      });
      await journey.you("use-key", "You press Enter: “Use Ctrl+Space”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "Toggle key: Ctrl+Space");
      });
      await journey.check("key-set", "Ctrl+Space toggles dictation; setup offers to add the mic", async () => {
        await expect(herdr).toShowInMod(popup, "Toggle key: Ctrl+Space");
        await expect(herdr).toShowInMod(popup, "Add the mic");
        await expect(herdr).toShowInMod(popup, "Skip, use the key");
      });
      await journey.you("add-mic", "You press Enter: “Add the mic”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "The mic is at the bottom right");
      });
      await journey.outcome("mic-added", "The mic is at the bottom right; setup asks you to try it with the real mic", async () => {
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
        await expect(herdr).toShowInMod(popup, "The mic is at the bottom right");
        await expect(herdr).toShowInMod(popup, "step:practice");
        await expect(herdr).toShowInMod(popup, "Try it");
      });
      await journey.you("try-it-agent", "You press Enter: “Try it”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "view:window");
      });
      await journey.check("coach-agent", "Setup steps aside to a window above the mic: press Ctrl+Space or click the mic, and read the sentence", async () => {
        await expect(herdr).toShowInMod(popup, "view:window");
        await expect(herdr).toShowInMod(popup, pressOrClick);
        await expect(herdr).toShowInMod(popup, `“${sentence}”`);
        await expect(herdr).toShowInMod(popup, "arrow:mic");
        await expect(herdr).toShowInMod(mod, "mic");
      });
      await journey.you("practice-start", "You press Ctrl+Space and read the sentence aloud", () => herdr.key("space", "Control_L"));
      await journey.check("practice-recording", "The mic records, its bars following your voice; setup tells you to speak", async () => {
        await expect(herdr).toShowInMod(mod, "recording");
        await expect(herdr).toShowInMod(popup, "practice:recording");
      });
      await journey.you("practice-finish", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
      await journey.outcome("practice-heard", "The mic shows its check mark; setup shows “I heard” and “That's it”; nothing is typed anywhere", async () => {
        await expect(herdr).toShowInMod(popup, "That's it");
        await expect(herdr).toShowInMod(popup, `I heard: “${sentence}”`);
        await expect(herdr).toShowInMod(mod, "inserted");
        await expect(herdr).not.toShowInTerminal(terminal, "Open the settings");
        await expect(herdr).toShowInMod(popup, "Done");
        await expect(herdr).toShowInMod(popup, "The text looks wrong");
        await expect(herdr).toShowNoNotes();
      });
      await journey.you("done", "You press Enter: “Done”", () => herdr.key("Return"));
      await journey.outcome("set", "Setup closes: Ctrl+Space in a terminal dictates", async () => {
        await expect(herdr).not.toShowOverlay(mod);
        expect(herdr.shared("herdr-voice.setup-done")).toBe(true);
      });
    });
  });

  test.describe("with Earful on PATH, problems", () => {
    test.use({ journeyOptions: { earful: true, mergeKeys: false } });

    test("Ctrl+Space already taken", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      let action = "";
      await journey.note("start-key-taken", "Earful and a model are there; your keys.json already binds Ctrl+Space", async () => {
        action = takeCtrlSpace(herdr);
      });
      await openSetup(herdr, journey, "choose-setup-key-taken", "Ctrl+Space taken");
      await journey.check("key-taken", "Setup says Ctrl+Space is taken and lists the three other free keys to pick from", async () => {
        await expect(herdr).toShowInMod(popup, "Ctrl+Space is already in use; pick another key. Press it in a terminal to start and to finish. Click one, or use ↑/↓ and Enter.");
        // The action that holds it is not named: its id means nothing to a person.
        await expect(herdr).not.toShowInMod(popup, action);
        await expect(herdr).not.toShowInMod(popup, "Ctrl+Space · suggested");
        await expect(herdr).toShowInMod(popup, "Ctrl+Alt+Space");
        await expect(herdr).toShowInMod(popup, "Alt+Shift+Space");
        await expect(herdr).toShowInMod(popup, "F8");
        await expect(herdr).toShowInMod(popup, "Use Ctrl+Alt+Space");
      });
      await journey.you("pick-f8", "You press ↓ twice, to F8", { branch: "taken" }, async () => {
        await herdr.key("Down");
        await herdr.key("Down");
        await expect(herdr).toShowInMod(popup, "Use F8");
      });
      await journey.you("use-other-key", "You press Enter: “Use F8”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "Toggle key: F8");
      });
      await journey.outcome("other-key-set", "F8 toggles dictation; your Ctrl+Space binding is kept", async () => {
        await expect(herdr).toShowInMod(popup, "Toggle key: F8");
        await expect(herdr).toShowInMod(popup, "step:mic");
        const keys = JSON.parse(readFileSync(join(herdr.home, "keys.json"), "utf8")) as { global: Record<string, string> };
        expect(keys.global["ctrl-space"]).toBe(action);
        expect(keys.global.f8).toBe("herdr-voice.toggle");
      });
    });

    test("Earful stops while setup is open", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful);
      await journey.note("start-stops", "Earful and a model are there; you start setup", () => {});
      await openSetup(herdr, journey, "choose-setup-stops", "Earful stops");
      await journey.check("setup-at-key", "Setup uses Earful and asks for the key", async () => {
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`);
        await expect(herdr).toShowInMod(popup, "step:key");
      });
      await journey.service("idle-exit", "Earful stops by itself (its idle exit); setup connects again, which starts it", async () => {
        // Only a connection that worked a while is made again on its own (mod/lib/earful.js RECONNECT_AFTER_MS).
        await new Promise((r) => setTimeout(r, 5_500));
        stopService(earful);
        await herdr.waitFor(() => serviceRunning(earful), waitMs, "setup to start Earful again");
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`);
      });
      await journey.check("still-at-key", "Nothing changed for you: setup still asks for the key", async () => {
        await expect(herdr).toShowInMod(popup, "step:key");
        await expect(herdr).not.toShowInMod(popup, "Start Earful");
      });
      let mend = () => {};
      await journey.service("cannot-start", "Earful stops again, and this time it can't start", { branch: "can't start" }, async () => {
        mend = breakScript(herdr);
        await new Promise((r) => setTimeout(r, 5_500));
        stopService(earful);
        await expect(herdr).toShowInMod(popup, "Start Earful");
      });
      await journey.check("start-service", "Setup shows “Start the dictation service” with “Start Earful”, and why it couldn't", async () => {
        await expect(herdr).toShowInMod(popup, "step:earful");
        await expect(herdr).toShowInMod(popup, "Start the dictation service");
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is installed but not running.`);
        await expect(herdr).toShowInMod(popup, "Start Earful");
      });
      await journey.you("start-earful", "Whatever stopped it is fixed; you press Enter: “Start Earful”", async () => {
        mend();
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "step:key");
      });
      await journey.outcome("started-again", "Earful runs again and setup goes on at the key", async () => {
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`);
        await expect(herdr).toShowInMod(popup, "step:key");
        expect(serviceRunning(earful)).toBe(true);
      });
    });

    test("Model download fails", async ({ herdr, journey, earful }) => {
      await prepare(earful, { installed: false, brokenModel: true });
      await journey.note("start-no-model", "Earful is on PATH; no speech model is installed yet", () => {});
      await openSetup(herdr, journey, "choose-setup-no-model", "no model");
      await journey.check("model-offered", "Setup asks for a speech model and suggests base", async () => {
        await expect(herdr).toShowInMod(popup, "Pick a speech model");
        await expect(herdr).toShowInMod(popup, "Download base");
      });
      await journey.you("download-model-fails", "You press Enter: “Download base”; the download fails", { branch: "download fails" }, async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "Retry");
      });
      await journey.outcome("model-failed", "Setup says dictation is unavailable: the server refused the download; Retry, or pick another model", async () => {
        await expect(herdr).toShowInMod(popup, "Dictation unavailable: the speech model base couldn't be downloaded. The download server refused it. Try again later or pick another model.");
        await expect(herdr).toShowInMod(popup, "Retry");
        await expect(herdr).toShowInMod(popup, "step:model");
        // The list stays, so another model can be picked.
        await expect(herdr).toShowInMod(popup, "tiny · 120 kB");
        await expect(herdr).toShowInMod(popup, "small · 500 kB");
      });
      await journey.you("pick-other-model", "You press ↓ to pick another model", async () => {
        await herdr.key("Down");
        await expect(herdr).toShowInMod(popup, "Download tiny");
      });
      await journey.check("other-model-offered", "Setup offers to download tiny instead", async () => {
        await expect(herdr).toShowInMod(popup, "Download tiny");
        await expect(herdr).not.toShowInMod(popup, "Retry");
      });
    });
  });

  test.describe("installing Earful", () => {
    test.use({ journeyOptions: { earful: "installable" } });

    test("Download and model pick", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
      const release = await prepare(earful, { installed: false });
      writeLock(herdr, release.lock);
      await journey.note("start-installable", "herdr-voice is installed but not placed; there is no Earful", () => {});
      await openSetup(herdr, journey, "choose-setup-install", "no Earful");
      await journey.check("install-offered", "Setup offers to install the dictation service and says why: speech to text on this machine, no audio leaves it", async () => {
        await expect(herdr).toShowInMod(popup, "Install the dictation service");
        await expect(herdr).toShowInMod(popup, `${why} Downloads Earful ${release.version} and checks it. No root needed.`);
        await expect(herdr).toShowInMod(popup, "Install");
      });
      // Each press waits until setup has moved on, so the screenshot never catches the work in between.
      await journey.you("install", "You press Enter: “Install”", { branch: "checksum matches" }, async () => {
        await herdr.key("Return");
        // The model row is listed all along; the step moving on is what says the install is done.
        await expect(herdr).toShowInMod(popup, "step:model");
      });
      await journey.outcome("installed", "Earful is downloaded, verified and installed; setup asks for a model", async () => {
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`);
        await expect(herdr).toShowInMod(popup, "Pick a speech model");
        await expect(herdr).toShowInMod(popup, "Download base");
        expect(existsSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current/earful"))).toBe(true);
      });
      await journey.you("download-model", "You press Enter: “Download base”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "Speech model: base");
      });
      await journey.outcome("model-installed", "The model and its voice activity model are installed; setup moves on", async () => {
        await expect(herdr).toShowInMod(popup, "Speech model: base");
        await expect(herdr).toShowInMod(popup, "step:mic");
      });
    });

    test("Checksum failure", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful, { installed: false, badChecksum: true });
      writeLock(herdr, release.lock);
      await journey.note("start-installable", "herdr-voice is installed but not placed; there is no Earful", () => {});
      await openSetup(herdr, journey, "choose-setup-install", "no Earful");
      await journey.check("install-offered", "Setup offers to install the dictation service and says why: speech to text on this machine, no audio leaves it", async () => {
        await expect(herdr).toShowInMod(popup, "Install the dictation service");
        await expect(herdr).toShowInMod(popup, `${why} Downloads Earful ${release.version} and checks it. No root needed.`);
        await expect(herdr).toShowInMod(popup, "Install");
      });
      await journey.you("install-bad", "You press Enter: “Install”", { branch: "checksum differs" }, async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "The download failed verification; nothing was installed");
      });
      await journey.outcome("verify-failed", "The download fails verification and nothing is installed", async () => {
        await expect(herdr).toShowInMod(popup, "The download failed verification; nothing was installed");
        expect(existsSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current"))).toBe(false);
      });
    });

    test.describe("in the dark theme", () => {
      // docs/setup.png, for the README: setup's first screen on a machine without Earful, in herdr's dark theme, as
      // herdr.dev is dark. Steps of their own: shared steps must look alike in every path, and these are dark.
      const picture = { file: "docs/setup.png", kind: "still", step: "install-offered-dark", crop: { x: 340, y: 104, width: 420, height: 500 } } as const;
      test.use({ journeyOptions: { earful: "installable", appearance: "dark", pictures: [picture] } });

      test("Install offered in the dark theme", async ({ herdr, journey, earful }) => {
        const release = await prepare(earful, { installed: false });
        writeLock(herdr, release.lock);
        await journey.note("start-installable-dark", "herdr-voice is installed but not placed; there is no Earful; herdr is dark", () => {});
        await openSetup(herdr, journey, "choose-setup-install-dark", "dark theme", "open-palette-dark");
        await journey.check("install-offered-dark", "Setup offers to install the dictation service, and reads in the dark theme", async () => {
          await expect(herdr).toShowInMod(popup, "Install the dictation service");
          await expect(herdr).toShowInMod(popup, `${why} Downloads Earful ${release.version} and checks it. No root needed.`);
          await expect(herdr).toShowInMod(popup, "Install");
        });
      });
    });
  });

  test.describe("updating Earful", () => {
    test.use({ journeyOptions: { earful: "installable" } });

    test("Earful too old", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful);
      writeLock(herdr, release.lock);
      const bin = join(earful.env().XDG_DATA_HOME!, "earful/bin");
      await journey.note("start-old", "herdr-voice is installed but not placed; Earful 0.0.9 is installed, older than herdr-voice needs", () => {
        oldEarful(bin, "0.0.9");
      });
      await openSetup(herdr, journey, "choose-setup-old", "Earful too old");
      await journey.check("update-offered", "Setup says Earful is too old, names the version it needs and offers “Update Earful”", async () => {
        await expect(herdr).toShowInMod(popup, "step:earful");
        await expect(herdr).toShowInMod(popup, `Earful 0.0.9 is too old; herdr-voice needs Earful ${release.version}`);
        await expect(herdr).toShowInMod(popup, "Update Earful");
      });
      await journey.you("update", "You press Enter: “Update Earful”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`);
      });
      await journey.outcome("updated", "The new Earful is installed beside the old one and used; setup moves on", async () => {
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`);
        await expect(herdr).toShowInMod(popup, "Speech model: base");
        await expect(herdr).toShowInMod(popup, "step:mic");
        expect(readlinkSync(join(bin, "current"))).toBe(release.version);
        expect(existsSync(join(bin, "0.0.9/earful"))).toBe(true);
      });
    });
  });

  test.describe("updating the copy in Earful's data folder", () => {
    test.use({ journeyOptions: { earful: "installable", installedEarful: OLD_EARFUL } });

    test("Earful older than the pinned release", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful);
      writeLock(herdr, release.lock);
      const bin = join(earful.env().XDG_DATA_HOME!, "earful/bin");
      let oldPid = 0;
      await journey.note("start-outdated", `Setup installed Earful ${OLD_EARFUL} earlier, and it still runs; herdr-voice now comes with Earful ${release.version}`, () => {
        oldPid = startInstalled(earful, OLD_EARFUL);
      });
      await openSetup(herdr, journey, "choose-setup-outdated", "Earful out of date");
      await journey.check("update-outdated-offered", "Earful is ready, so setup goes on at the mic; beside Earful it says a newer one is available and offers “Update Earful”", async () => {
        await expect(herdr).toShowInMod(popup, `Earful ${OLD_EARFUL} is ready`);
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is available`);
        await expect(herdr).toShowInMod(popup, "Update Earful");
        // The update holds up no step.
        await expect(herdr).toShowInMod(popup, "step:mic");
      });
      await journey.you("update-outdated", "You press U: “Update Earful”", async () => {
        await herdr.key("u");
        await expect(herdr).toShowInMod(popup, `Updated to Earful ${release.version}`);
      });
      await journey.outcome("updated-outdated", "The old service is stopped and the new Earful runs; setup is still at the mic", async () => {
        // The version the running service reports in `hello`: the old one is no longer what setup talks to.
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`);
        await expect(herdr).toShowInMod(popup, `Updated to Earful ${release.version}`);
        await expect(herdr).not.toShowInMod(popup, "Update Earful");
        await expect(herdr).toShowInMod(popup, "step:mic");
        expect(readlinkSync(join(bin, "current"))).toBe(release.version);
        expect(existsSync(join(bin, OLD_EARFUL, "earful"))).toBe(true);
        await newService(herdr, earful, oldPid);
      });
    });
  });

  test.describe("installing Earful from the mic", () => {
    test.use({ journeyOptions: { ...options, earful: "installable" } });

    test("Setup from the mic's badge", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful, { installed: false });
      writeLock(herdr, release.lock);
      await journey.note("start-badge", "The mic is placed, but there is no Earful yet", () => {});
      await journey.check("badge", "The mic shows a blue dot: dictation needs setting up", async () => {
        await expect(herdr).toShowInMod(mod, "badge:setup");
      });
      await journey.you("click-badge", "You click the mic", { branch: "from the mic" }, () => clickMic(herdr));
      await journey.outcome("setup-from-badge", "Setup opens at “Install the dictation service”", async () => {
        await expect(herdr).toShowOverlay(mod);
        await expect(herdr).toShowInMod(popup, "step:earful");
        await expect(herdr).toShowInMod(popup, "Install the dictation service");
        await expect(herdr).toShowInMod(popup, "Install");
      });
    });
  });

  test.describe("installing Earful, failures", () => {
    test.use({ journeyOptions: { earful: "installable" } });

    test("Download fails", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful, { installed: false });
      // A release the server does not have: the download itself fails.
      const missing = { url: `${release.base}/missing.tar.gz`, sha256: release.lock.assets["linux-x86_64"].sha256 };
      writeLock(herdr, { ...release.lock, assets: { "linux-x86_64": missing, "linux-aarch64": missing } });
      await journey.note("start-installable", "herdr-voice is installed but not placed; there is no Earful", () => {});
      await openSetup(herdr, journey, "choose-setup-install", "no Earful");
      await journey.check("install-offered", "Setup offers to install the dictation service and says why: speech to text on this machine, no audio leaves it", async () => {
        await expect(herdr).toShowInMod(popup, "Install the dictation service");
        await expect(herdr).toShowInMod(popup, `${why} Downloads Earful ${release.version} and checks it. No root needed.`);
        await expect(herdr).toShowInMod(popup, "Install");
      });
      await journey.you("install-unreachable", "You press Enter: “Install”", { branch: "download fails" }, async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "The download failed");
      });
      await journey.outcome("download-failed", "The download fails; nothing is installed and Install is offered again", async () => {
        await expect(herdr).toShowInMod(popup, "The download failed");
        await expect(herdr).toShowInMod(popup, "Install");
        expect(existsSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current"))).toBe(false);
      });
    });

    // "Then run setup again" (the NixOS install message): setup closed opens again with the first "Voice: start or
    // finish". The gallery dry run seemed to need two; its close (`overlay.close --id herdr-voice`) had closed nothing,
    // so its first `mod.open` closed setup, as a second `mod.open` does.
    test("Closed, then opened again", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful, { installed: false });
      writeLock(herdr, release.lock);
      await journey.note("start-installable", "herdr-voice is installed but not placed; there is no Earful", () => {});
      await openSetup(herdr, journey, "choose-setup-install", "no Earful");
      await journey.you("close-setup-esc", "You press Esc: setup closes", { branch: "closed" }, async () => {
        await herdr.key("Escape");
        await expect(herdr).not.toShowOverlay(mod);
      });
      await openSetup(herdr, journey, "choose-setup-again", undefined, "open-palette-again");
      await journey.check("setup-reopened", "Setup is open again, at the install step", async () => {
        await expect(herdr).toShowInMod(popup, "step:earful");
        await expect(herdr).toShowInMod(popup, "Install the dictation service");
      });
    });
  });

  test.describe("skipping the mic", () => {
    test.use({ journeyOptions: { earful: true } });

    test("Skip, use the key", async ({ herdr, journey, earful }) => {
      await prepare(earful, { slow: true });
      let terminal = "";
      await journey.note("start-agent-key", "An agent runs; Earful, a model and the key are there; the mic is not placed", async () => {
        terminal = await openAgent(herdr);
      });
      await openSetup(herdr, journey, "choose-setup-skip", "no mic", "open-palette-agent");
      await journey.check("mic-offered", "Setup offers to add the mic, or to skip it", async () => {
        await expect(herdr).toShowInMod(popup, "Add the mic");
        await expect(herdr).toShowInMod(popup, "Skip, use the key");
      });
      await journey.you("skip-mic", "You press S: “Skip, use the key”", { branch: "skip" }, async () => {
        await herdr.key("s");
        await expect(herdr).toShowInMod(popup, "No mic: the key dictates");
      });
      await journey.outcome("key-only", "No mic shows; a hidden copy answers the key", async () => {
        await expect(herdr).toShowInMod(popup, "No mic: the key dictates");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
      });
      await journey.you("try-it-key", "You press Enter: “Try it”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "view:window");
      });
      await journey.check("coach-key", "Setup steps aside and teaches the key alone: press Ctrl+Space and read the sentence", async () => {
        await expect(herdr).toShowInMod(popup, pressKey);
        await expect(herdr).not.toShowInMod(popup, pressOrClick);
        await expect(herdr).not.toShowInMod(popup, "arrow:mic");
      });
      await journey.you("practice-start-key", "You press Ctrl+Space and read the sentence aloud", () => herdr.key("space", "Control_L"));
      await journey.check("practice-recording-key", "With no mic on screen, setup shows the bars following your voice", async () => {
        earful.release("mic-open");
        await expect(herdr).toShowInMod(popup, "practice:recording");
        await expect(herdr).toShowInMod(popup, "bars");
      });
      await journey.you("practice-finish-key", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
      await journey.outcome("practice-heard-key", "Setup shows what it heard; nothing is typed anywhere", async () => {
        await expect(herdr).toShowInMod(popup, `I heard: “${sentence}”`);
        await expect(herdr).not.toShowInTerminal(terminal, "Open the settings");
        await expect(herdr).toShowNoNotes();
      });
      await journey.you("close-setup", "You press Enter: “Done”", async () => {
        // The next dictation's opening is held again, so its Starting can be seen.
        earful.shut("mic-open");
        await herdr.key("Return");
        await expect(herdr).not.toShowOverlay(mod);
      });
      await journey.check("skipped-notice", "Where the mic would be, a note says once that the key dictates, with Settings", async () => {
        // Kept for the next step, which presses its button.
        await expectSlot(herdr, "No mic · the key dictates", { keep: true });
        await expect(herdr).toShowInMod(mod, "Settings", { keep: true });
        await expect(herdr).toShowNoNotes();
      });
      await journey.you("press-settings-skipped", "You open the palette and choose “Voice: press the message's button”", () => pressMessageButton(herdr));
      await journey.outcome("settings-from-skip", "The settings open, with “Add the mic”", async () => {
        await expect(herdr).toShowOverlay(mod);
        await expect(herdr).toShowInMod(popup, "Add the mic");
      });
      await journey.you("dictate-key-only", "You close the settings and press Ctrl+Space in the agent's pane", async () => {
        await herdr.key("Escape");
        await expect(herdr).not.toShowOverlay(mod);
        await herdr.do("pane.focus", { terminal });
        await herdr.key("space", "Control_L");
      });
      await journey.check("starting-key-only", "“Starting” shows where the mic would be", () => expectSlot(herdr, "Starting"));
      await journey.service("recording-key-only", "The microphone opens: the control records there, with its level meter", async () => {
        earful.release("mic-open");
        await expectSlot(herdr, "recording");
      });
      await journey.you("finish-key-only", "You read the sentence and press Ctrl+Space again", () => herdr.key("space", "Control_L"));
      await journey.check("transcribing-key-only", "“Transcribing” shows in the same spot", () => expectSlot(herdr, "Transcribing"));
      await journey.outcome("key-only-inserted", "The text is in the agent's input, not sent, and the check mark shows", async () => {
        earful.release("transcribed");
        await expectSlot(herdr, "inserted");
        await expect(herdr).toShowInTerminal(terminal, `> ${sentence}`);
        await expect(herdr).not.toShowInTerminal(terminal, "sent:");
      });
      await journey.check("key-only-empty", "Then the spot is empty again", () => expectEmptySlot(herdr));
    });

    test("Herdr's own layout", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      await journey.note("start-main", "herdr-app shows its own layout, “Herdr”; the mic is not placed", async () => {
        await herdr.do("layout.switch", { name: "main" });
        await expect(herdr).toShowLayout("main");
      });
      await openSetup(herdr, journey, "choose-setup-main", "built-in layout", "open-palette-main");
      await journey.check("copy-offered", "Setup explains it makes a copy of Herdr's layout", async () => {
        await expect(herdr).toShowInMod(popup, "Make my copy with the mic");
      });
      await journey.you("make-copy", "You press Enter: “Make my copy with the mic”", { branch: "built-in" }, async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "The mic is at the bottom right");
      });
      await journey.outcome("copy-made", "herdr shows the copy, “Herdr + mic”, with the mic", async () => {
        await expect(herdr).toShowLayout("main-mic");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
        await expect(herdr).toShowInMod(popup, "The mic is at the bottom right");
      });
      await journey.check("main-unchanged", "Switched back, “Herdr” itself is unchanged: no mic", async () => {
        await herdr.key("Escape");
        await herdr.do("layout.switch", { name: "main" });
        await expect(herdr).toShowLayout("main");
        await expect(herdr).not.toShowFloat("herdr-voice-mic");
      });
    });

    test("Herdr's own layout, key only", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      await journey.note("start-main", "herdr-app shows its own layout, “Herdr”; the mic is not placed", async () => {
        await herdr.do("layout.switch", { name: "main" });
        await expect(herdr).toShowLayout("main");
      });
      await openSetup(herdr, journey, "choose-setup-main", "built-in layout", "open-palette-main");
      await journey.check("copy-offered", "Setup explains it makes a copy of Herdr's layout", async () => {
        await expect(herdr).toShowInMod(popup, "Make my copy with the mic");
      });
      await journey.you("skip-main", "You press S: “Skip, use the key”", { branch: "key only" }, async () => {
        await herdr.key("s");
        await expect(herdr).toShowInMod(popup, "No mic: the key dictates");
      });
      await journey.outcome("key-copy-made", "herdr shows the copy “Herdr + key”: no mic shows, a hidden copy answers the key", async () => {
        await expect(herdr).toShowLayout("main-key");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
      });
      await journey.check("main-unchanged", "Switched back, “Herdr” itself is unchanged: no mic", async () => {
        await herdr.key("Escape");
        await herdr.do("layout.switch", { name: "main" });
        await expect(herdr).toShowLayout("main");
        await expect(herdr).not.toShowFloat("herdr-voice-mic");
      });
    });
  });

  test.describe("practice", () => {
    test.use({ journeyOptions: { ...options } });

    test("Practice not heard", async ({ herdr, journey, earful }) => {
      await prepare(earful, { devices: twoMics });
      await practiceOffered(herdr, journey, "not practised");
      await journey.you("practice-silent", "You press Ctrl+Space and speak, but the default microphone hears nothing", () => herdr.key("space", "Control_L"));
      await journey.outcome("cant-hear", "After 4 seconds of silence setup stops the practice, says it can't hear you and lists the microphones with their live levels", async () => {
        await expect(herdr).toShowInMod(popup, "We can't hear you. Speak and watch which bars move, then pick that microphone: click it, or use ↑/↓ and Enter.");
        // Setup stopped the practice, not you: the mic says nothing about it.
        await expect(herdr).toShowInMod(mod, "mic");
        await expect(herdr).not.toShowInMod(mod, "Discarded");
        await expect(herdr).toShowInMod(popup, "practice:flat");
        // The practice dictation has stopped: no session is left.
        await expect(herdr).toShowInMod(popup, "session:none");
        await expect(herdr).toShowInMod(popup, "System default (Built-in Microphone)");
        await expect(herdr).toShowInMod(popup, "Built-in Microphone");
        // The headset's bars move as you speak; the built-in microphone's stay flat.
        await expect(herdr).toShowInMod(popup, "heard:USB Headset");
        await expect(herdr).not.toShowInMod(popup, "heard:Built-in Microphone");
      });
      await journey.you("pick-headset", "You press ↓ three times, to USB Headset", { branch: "not heard" }, async () => {
        for (let i = 0; i < 3; i++) await herdr.key("Down");
        await expect(herdr).toShowInMod(popup, "Use USB Headset");
      });
      await journey.you("use-headset", "You press Enter: “Use USB Headset”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "practice:idle");
      });
      await journey.check("headset-picked", "Setup uses the headset and asks you to try again", async () => {
        await expect(herdr).toShowInMod(popup, `Microphone: USB Headset. ${pressOrClick}`);
      });
      await journey.you("practice-retry", "You press Ctrl+Space and read the sentence aloud", () => herdr.key("space", "Control_L"));
      await journey.check("practice-recording-headset", "The mic records from the headset, its bars following your voice", async () => {
        await expect(herdr).toShowInMod(mod, "recording");
        await expect(herdr).toShowInMod(popup, "practice:recording");
      });
      await journey.you("practice-retry-finish", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
      await journey.outcome("practice-heard-headset", "Setup heard you: it shows what you said and “That's it”", async () => {
        await expect(herdr).toShowInMod(popup, "That's it");
        await expect(herdr).toShowInMod(popup, `I heard: “${sentence}”`);
        await expect(herdr).toShowInMod(mod, "inserted");
      });
    });

    test("Practice at a larger zoom", async ({ herdr, journey, earful }) => {
      // Owner feedback: with herdr zoomed in, setup's window ran off the window's right edge and over the mic.
      await prepare(earful);
      await journey.note("start-zoomed", "Earful, a model, the key and the mic are there; herdr is zoomed in to 120 %", async () => {
        await herdr.do("app.zoom_in");
        await herdr.do("app.zoom_in");
        await herdr.waitFor(async () => (await herdr.status()).zoom === 1.2, waitMs, "herdr's zoom to be 1.2");
        await expect(herdr).toShowInMod(mod, "mic");
      });
      await openSetup(herdr, journey, "choose-setup-zoomed", "zoomed", "open-palette-zoomed");
      await journey.you("try-it-zoomed", "You press Enter: “Try it”", async () => {
        await expect(herdr).toShowInMod(popup, "Try it");
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "view:window");
      });
      await journey.check("coach-zoomed", "Setup's window sits above the mic and leaves all of it free", async () => {
        await expect(herdr).toShowInMod(popup, pressOrClick);
        await expect(herdr).toShowInMod(popup, "arrow:mic");
        await expectMicUncovered(herdr);
      });
      await journey.you("practice-click-zoomed", "You click the mic and read the sentence aloud", async () => {
        await clickMic(herdr);
        await expect(herdr).toShowInMod(mod, "recording");
      });
      await journey.you("practice-finish-zoomed", "You click ■ on the mic", () => clickMic(herdr, "right"));
      await journey.outcome("practice-heard-zoomed", "Setup shows what you said and “That's it”", async () => {
        await expect(herdr).toShowInMod(popup, "That's it");
        await expect(herdr).toShowInMod(popup, `I heard: “${sentence}”`);
        await expect(herdr).toShowInMod(mod, "inserted");
      });
    });

    test("Text looks wrong", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      await practiceOffered(herdr, journey, "not practised");
      await journey.you("practice-click", "You click the mic and read the sentence aloud", { branch: "heard" }, async () => {
        await clickMic(herdr);
        await expect(herdr).toShowInMod(mod, "recording");
      });
      await journey.check("practice-recording-click", "The mic records, its bars following your voice; setup tells you to speak", async () => {
        await expect(herdr).toShowInMod(mod, "recording");
        await expect(herdr).toShowInMod(popup, "practice:recording");
      });
      await journey.you("practice-finish-click", "You click ■ on the mic", () => clickMic(herdr, "right"));
      await journey.outcome("practice-heard-placed", "Setup shows what you said and “That's it”", async () => {
        await expect(herdr).toShowInMod(popup, "That's it");
        await expect(herdr).toShowInMod(popup, `I heard: “${sentence}”`);
        await expect(herdr).toShowInMod(popup, "The text looks wrong");
        await expect(herdr).toShowInMod(mod, "inserted");
      });
      await journey.you("text-wrong", "The text is not what you said: you press W, “The text looks wrong”", { branch: "text looks wrong" }, async () => {
        await herdr.key("w");
        await expect(herdr).toShowInMod(popup, "Try a larger model");
      });
      await journey.check("larger-offered", "Setup offers the next model up, small, with its size, or to keep base", async () => {
        await expect(herdr).toShowInMod(popup, "A larger model, small (500 kB), understands speech better than base but is slower. Download it and try again?");
        await expect(herdr).toShowInMod(popup, "Download small");
        await expect(herdr).toShowInMod(popup, "Keep base");
      });
      const again = `Now try again with the larger model. ${pressOrClick}`;
      await journey.you("download-small", "You press Enter: “Download small”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, again);
      });
      await journey.outcome("small-installed", "The larger model is installed and selected; setup asks you to try again", async () => {
        await expect(herdr).toShowInMod(popup, again);
        // Selected: Earful's config now names it (setup's window shows only the practice).
        expect(readFileSync(join(earful.env().XDG_CONFIG_HOME!, "earful/config.toml"), "utf8")).toMatch(/model = "small"/);
        expect(existsSync(join(earful.env().XDG_DATA_HOME!, "earful/models/ggml-small.bin"))).toBe(true);
      });
      await journey.you("practice-start-small", "You press Ctrl+Space and read the sentence aloud", () => herdr.key("space", "Control_L"));
      await journey.check("practice-recording-small", "The mic records with the larger model", async () => {
        await expect(herdr).toShowInMod(mod, "recording");
        await expect(herdr).toShowInMod(popup, "practice:recording");
      });
      await journey.you("practice-finish-small", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
      await journey.outcome("practice-heard-small", "Setup shows what you said with the larger model and “That's it”", async () => {
        await expect(herdr).toShowInMod(popup, "That's it");
        await expect(herdr).toShowInMod(popup, `I heard: “${sentence}”`);
        await expect(herdr).toShowInMod(mod, "inserted");
      });
      await journey.you("done-small", "You press Enter: “Done”", () => herdr.key("Return"));
      await journey.outcome("closed-small", "Setup closes", async () => {
        await expect(herdr).not.toShowOverlay(mod);
      });
    });

    test("Run setup again", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      await setupDoneThenAgain(herdr, journey);
    });

    test("The key at the practice step", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      await practiceInDialog(herdr, journey, "not practised");
      await journey.you("key-in-dialog", "You press Ctrl+Space in setup, as the step says", { branch: "the key" }, async () => {
        await herdr.key("space", "Control_L");
        await expect(herdr).toShowInMod(popup, "view:window");
      });
      await journey.outcome("key-tries-it", "The key does what “Try it” does: setup steps aside to its window above the mic", async () => {
        await expect(herdr).toShowInMod(popup, pressOrClick);
        await expect(herdr).toShowInMod(mod, "mic");
      });
    });

    test("Key during the hand-off, then Esc", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      let terminal = "";
      await journey.note("start-handoff", "An agent runs; Earful, a model, the key and the mic are there; only the practice is left", async () => {
        terminal = await openAgent(herdr);
        await expect(herdr).toShowInMod(mod, "mic");
      });
      await openSetup(herdr, journey, "choose-setup-handoff", "hand-off", "open-palette-handoff");
      await journey.you("handoff-keys", "You press Enter: “Try it”, and Ctrl+Space at once, twice", async () => {
        await herdr.key("Return");
        await herdr.key("space", "Control_L");
        await new Promise((r) => setTimeout(r, 1500));
        await herdr.key("space", "Control_L");
        await expect(herdr).toShowInMod(popup, "view:window");
      });
      await journey.you("esc-window", "You press Esc: setup closes", async () => {
        // Whatever the key started in the meantime was setup's practice, never a dictation into the agent.
        await new Promise((r) => setTimeout(r, 1500));
        await herdr.key("Escape");
        await expect(herdr).not.toShowOverlay(mod);
      });
      await journey.outcome("handoff-nothing-typed", "Nothing was typed into the agent, and no practice is left running", async () => {
        await expect(herdr).not.toShowInTerminal(terminal, "Open the settings");
        await expect(herdr).toShowInMod(mod, "mic");
        expect(herdr.shared("herdr-voice.practice-session") ?? null).toBe(null);
        expect(herdr.shared("herdr-voice.practice") ?? null).toBe(null);
      });
    });

    test("Esc while the practice records", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      await practiceOffered(herdr, journey, "not practised");
      await journey.you("practice-start-esc", "You press Ctrl+Space and start reading", { branch: "Esc" }, async () => {
        await herdr.key("space", "Control_L");
        await expect(herdr).toShowInMod(mod, "recording");
      });
      await journey.you("esc-recording", "You press Esc", async () => {
        await herdr.key("Escape");
        await expect(herdr).not.toShowOverlay(mod);
      });
      await journey.outcome("esc-cancelled", "Setup closes and the practice is cancelled: the mic is idle, nothing kept running", async () => {
        await expect(herdr).toShowInMod(mod, "mic");
        await expect(herdr).not.toShowInMod(mod, "Discarded");
        expect(herdr.shared("herdr-voice.practice-session") ?? null).toBe(null);
      });
      await journey.you("key-after-esc", "You press Ctrl+Space", () => herdr.key("space", "Control_L"));
      await journey.outcome("no-terminal-after-esc", "No terminal is focused: the mic says so; no practice was left to finish", async () => {
        await expect(herdr).toShowInMod(mod, "Focus a terminal to dictate");
      });
    });

    test("The mic removed while setup waits", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      await practiceOffered(herdr, journey, "not practised");
      await journey.note("mic-removed", "Meanwhile the mic is taken out of the layout", { branch: "mic removed" }, async () => {
        const file = join(herdr.home, "layouts/journey.json");
        const layout = JSON.parse(readFileSync(file, "utf8"));
        const strip = (n: { floating?: { content?: { mod?: string } }[]; children?: unknown[] }) => {
          if (n.floating) n.floating = n.floating.filter((b) => b.content?.mod !== mod);
          for (const c of (n.children ?? []) as (typeof n)[]) strip(c);
        };
        strip(layout);
        await herdr.do("layout.set", { layout });
        await expect(herdr).not.toShowFloat("herdr-voice-mic");
      });
      await journey.check("window-stuck", "Setup's window says another step needs doing first and offers “Back to setup”", async () => {
        await expect(herdr).toShowInMod(popup, "Setup needs a step before you can try it: add the mic.");
        await expect(herdr).toShowInMod(popup, "Back to setup");
      });
      await journey.you("back-to-setup", "You press Enter: “Back to setup”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "view:dialog");
      });
      await journey.outcome("setup-at-mic", "Setup is back as a dialog, at “Add the mic”", async () => {
        await expect(herdr).toShowInMod(popup, "step:mic");
        await expect(herdr).toShowInMod(popup, "Add the mic");
      });
    });

    test("Skip the practice", async ({ herdr, journey, earful }) => {
      await prepare(earful);
      let terminal = "";
      await journey.note("start-placed-agent", "An agent runs; Earful, a model, the key and the mic are there; only the practice is left", async () => {
        terminal = await openAgent(herdr);
        await expect(herdr).toShowInMod(mod, "mic");
      });
      await openSetup(herdr, journey, "choose-setup-practice-agent", "skip practice", "open-palette-placed-agent");
      await journey.check("practice-offered-agent", "Setup asks you to try it", async () => {
        await expect(herdr).toShowInMod(popup, "step:practice");
        await expect(herdr).toShowInMod(popup, "Skip");
      });
      await journey.you("skip-practice", "You press S: “Skip”", { branch: "skip" }, async () => {
        await herdr.key("s");
        await expect(herdr).toShowInMod(popup, "step:done");
      });
      await journey.outcome("setup-skipped", "Setup is done without the practice: “You're set”, the practice marked as skipped, and Done", async () => {
        await expect(herdr).toShowInMod(popup, "You're set. Press Ctrl+Space in a terminal to dictate.");
        await expect(herdr).toShowInMod(popup, "Practice skipped");
        await expect(herdr).not.toShowInMod(popup, "That's it");
        await expect(herdr).toShowInMod(popup, "Done");
      });
      await journey.you("dictate-after-skip", "You press Enter: “Done”, then Ctrl+Space in the agent's pane", async () => {
        await herdr.key("Return");
        await expect(herdr).not.toShowOverlay(mod);
        await herdr.do("pane.focus", { terminal });
        await herdr.key("space", "Control_L");
      });
      await journey.check("recording-after-skip", "The mic records as normal", async () => {
        await expect(herdr).toShowInMod(mod, "recording");
      });
      await journey.you("finish-after-skip", "You read the sentence and press Ctrl+Space again", () => herdr.key("space", "Control_L"));
      await journey.outcome("inserted-after-skip", "The text is in the agent's input, not sent", async () => {
        await expect(herdr).toShowInTerminal(terminal, `> ${sentence}`);
        await expect(herdr).not.toShowInTerminal(terminal, "sent:");
        await expect(herdr).toShowInMod(mod, "inserted");
      });
    });
  });
});

/** Setup ended (practice skipped, Done); later the palette opens the settings, and "Run setup again" reaches setup. */
async function setupDoneThenAgain(herdr: Herdr, journey: Journey) {
  await journey.note("start-run-again", "Earful, a model, the key and the mic are there; only the practice is left", async () => {
    await expect(herdr).toShowInMod(mod, "mic");
  });
  await openSetup(herdr, journey, "choose-setup-run-again", undefined, "open-palette-run-again");
  await journey.you("skip-then-done", "You press S: “Skip”, then Enter: “Done”", async () => {
    await herdr.key("s");
    await expect(herdr).toShowInMod(popup, "step:done");
    await herdr.key("Return");
    await expect(herdr).not.toShowOverlay(mod);
  });
  await journey.you("open-palette-done", "Later, you open the palette and type “Voice: settings”", async () => {
    await herdr.key("p", "Control_L", "Shift_L");
    await herdr.type("Voice: settings");
  });
  await journey.you("choose-settings", "You choose “Voice: settings”", async () => {
    await herdr.key("Return");
    await expect(herdr).toShowOverlay(mod);
  });
  await journey.check("settings-run-again", "Setup has ended, so the settings open, with “Run setup again” at the top", async () => {
    await expect(herdr).toShowInMod(popup, "Run setup again");
    await expect(herdr).toShowInMod(popup, "Toggle key: Ctrl+Space");
  });
  await journey.you("run-again", "You press S: “Run setup again”", async () => {
    await herdr.key("s");
    await expect(herdr).toShowInMod(popup, "view:dialog");
  });
  await journey.outcome("setup-again", "Setup runs again: the done steps are ticked and it offers the practice", async () => {
    await expect(herdr).toShowInMod(popup, "step:practice");
    await expect(herdr).toShowInMod(popup, "Toggle key: Ctrl+Space");
    await expect(herdr).toShowInMod(popup, "Try it");
    expect(herdr.shared("herdr-voice.setup-done")).toBe(false);
  });
}

/** The first steps of a path where only the practice is left: setup opened from the palette, at "Try it". */
async function practiceInDialog(herdr: Herdr, journey: Journey, branch: string) {
  await journey.note("start-placed", "Earful, a model, the key and the mic are there; only the practice is left", async () => {
    await expect(herdr).toShowInMod(mod, "mic");
  });
  await openSetup(herdr, journey, "choose-setup-practice", branch, "open-palette-placed");
  await journey.check("practice-offered", "Setup asks you to try it with the real mic", async () => {
    await expect(herdr).toShowInMod(popup, "step:practice");
    await expect(herdr).toShowInMod(popup, "Try it");
  });
}

/**
 * Fails unless the pointer reaches the mic at each of its four corners and its middle: herdr says the mic is hovered
 * only when nothing lies over it, so setup's window covers none of it. Moves the pointer away afterwards.
 */
async function expectMicUncovered(herdr: Herdr): Promise<void> {
  const [x, y, w, h] = await floatBounds(herdr);
  const points = [[x + 3, y + 3], [x + w - 3, y + 3], [x + 3, y + h - 3], [x + w - 3, y + h - 3], [x + w / 2, y + h / 2]].map(([px, py]) => [Math.round(px), Math.round(py)]);
  let from = [700, 450];
  for (const [px, py] of points) {
    await herdr.sandbox(["move", String(from[0]), String(from[1]), String(px), String(py)]);
    from = [px, py];
    const hovered = async () => ((await herdr.status()).floats as Record<string, { hovered?: boolean }> | undefined)?.["herdr-voice-mic"]?.hovered === true;
    await herdr.waitFor(hovered, waitMs, `the mic to be hovered at (${px}, ${py}), not covered`);
  }
  await herdr.sandbox(["move", String(from[0]), String(from[1]), "700", "450"]);
}

/** The first steps of a path that practises: setup opened from the palette, then “Try it”. */
async function practiceOffered(herdr: Herdr, journey: Journey, branch: string) {
  await practiceInDialog(herdr, journey, branch);
  await journey.you("try-it", "You press Enter: “Try it”", async () => {
    await herdr.key("Return");
    await expect(herdr).toShowInMod(popup, "view:window");
  });
  await journey.check("coach", "Setup steps aside to a window above the mic: press Ctrl+Space or click the mic, and read the sentence", async () => {
    await expect(herdr).toShowInMod(popup, pressOrClick);
    await expect(herdr).toShowInMod(popup, `“${sentence}”`);
    await expect(herdr).toShowInMod(popup, "arrow:mic");
    await expect(herdr).toShowInMod(mod, "mic");
  });
}

/** Binds Ctrl+Space in the sandbox's keys.json to one of herdr's own actions, as a person may have; returns it. */
function takeCtrlSpace(herdr: Herdr): string {
  const file = join(herdr.home, "keys.json");
  const keys = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
  const action = Object.values(keys).flatMap((section) => Object.values(section ?? {})).find((a): a is string => typeof a === "string" && !a.startsWith("herdr-voice."));
  if (!action) throw new Error(`no action to bind in ${file}`);
  keys.global = { ...(keys.global ?? {}), "ctrl-space": action };
  writeFileSync(file, `${JSON.stringify(keys, null, 2)}\n`);
  return action;
}

/**
 * An Earful the mod installed earlier, now too old: `bin/<version>/earful`, made current. It is a stand-in, not
 * Earful: setup judges an Earful by the protocol `earful version --json` reports, and the test-mode build always
 * reports this commit's protocol (a script's `earful_version` changes only the version), so no build of this
 * commit can be too old. ADR 0021's "real Earful built from the same commit" still holds for the Earful setup
 * installs and then uses; the stand-in plays only the past. It reports `version` and protocol 0.9.0 (older than
 * the mod's 1.0) and does nothing else, as setup only asks its version and asks it to stop, so stopping an old
 * running service is not exercised here (it is in "Earful older than the pinned release", `placeInstalledEarful`).
 */
function oldEarful(bin: string, version: string): void {
  const dir = join(bin, version);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "earful");
  writeFileSync(file, `#!/bin/sh\n[ "$1" = version ] && printf '%s\\n' '{"version":"${version}","protocol":"0.9.0"}'\nexit 0\n`);
  chmodSync(file, 0o755);
  symlinkSync(version, join(bin, "current"));
}
