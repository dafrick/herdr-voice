// Journey J1.2 "Install, first run and practice" (add-voice-dictation task 10.2; herdr-app-ui spec "Earful setup",
// "One-click Earful install", "Keyboard toggle", "Mod places the mic on request", "Guided first dictation"). The mod
// is installed but not placed; setup opens from the palette. Earful runs in test mode: on PATH, or installed by
// setup from a release made of the test-mode build and served by a local fixture server (never a real release),
// with a model catalogue served the same way (Earful's CONTRIBUTING, "Test scripts").
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Release } from "../../../../scripts/journeys/journey.ts";
import { mod, openAgent, openSetup, options, popup, writeLock } from "./helpers.ts";

const sentence = "Open the settings file and add a test for the parser.";

/** The script of a path: the release's models (`installed` already in the models folder), and what is said. */
async function prepare(earful: Earful, { installed = true, silent = false, badChecksum = false } = {}): Promise<Release> {
  const release = await earful.serveRelease({ badChecksum });
  earful.script({
    models: release.models,
    audio: silent ? { source: "silence" } : { source: "wav", path: earful.writeTone() },
    transcripts: [{ result: "text", text: sentence, delay_ms: 300 }],
  });
  if (installed) for (const m of release.models.filter((m) => m.id === "base" || m.vad)) earful.installModel(m);
  return release;
}

test.describe("J1.2 Install, first run and practice", () => {
  test.describe("with Earful on PATH", () => {
    test.use({ journeyOptions: { earful: true, mergeKeys: false } });

    test("Earful on PATH reused, practice heard", async ({ herdr, journey, earful }) => {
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
      await journey.outcome("mic-added", "The mic is at the bottom right; setup asks you to try it", async () => {
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
        await expect(herdr).toShowInMod(popup, "The mic is at the bottom right");
        await expect(herdr).toShowInMod(popup, "step:practice");
      });
      await journey.you("practice-start", "You press Ctrl+Space and read the sentence aloud", () => herdr.key("space", "Control_L"));
      await journey.check("practice-recording", "Setup coaches you while it records", async () => {
        await expect(herdr).toShowInMod(popup, "practice:recording");
      });
      await journey.you("practice-finish", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
      await journey.outcome("practice-heard", "Setup shows what you said and “That's it”; nothing is typed anywhere", async () => {
        await expect(herdr).toShowInMod(popup, "That's it");
        await expect(herdr).toShowInMod(popup, `You said: “${sentence}”`);
        await expect(herdr).not.toShowInTerminal(terminal, "Open the settings");
        await expect(herdr).toShowNoNotes();
      });
      await journey.you("done", "You press Enter: “Done”", () => herdr.key("Return"));
      await journey.outcome("set", "Setup is done: press Ctrl+Space in a terminal to dictate", async () => {
        await expect(herdr).toShowInMod(popup, "step:done");
      });
    });
  });

  test.describe("installing Earful", () => {
    test.use({ journeyOptions: { earful: "installable" } });

    test("Download and model pick", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful, { installed: false });
      writeLock(herdr, release.lock);
      await journey.note("start-installable", "herdr-voice is installed but not placed; there is no Earful", () => {});
      await openSetup(herdr, journey, "choose-setup-install", "no Earful");
      await journey.check("install-offered", "Setup offers to install the dictation service", async () => {
        await expect(herdr).toShowInMod(popup, "Install the dictation service");
        await expect(herdr).toShowInMod(popup, "Install");
      });
      // Each press waits until setup has moved on, so the screenshot never catches the work in between.
      await journey.you("install", "You press Enter: “Install”", { branch: "checksum matches" }, async () => {
        await herdr.key("Return");
        // The model row is listed all along; the step moving on is what says the install is done.
        await expect(herdr).toShowInMod(popup, "step:model", { timeout: 30_000 });
      });
      await journey.outcome("installed", "Earful is downloaded, verified and installed; setup asks for a model", async () => {
        await expect(herdr).toShowInMod(popup, `Earful ${release.version} is ready`, { timeout: 30_000 });
        await expect(herdr).toShowInMod(popup, "Pick a speech model");
        await expect(herdr).toShowInMod(popup, "Download base");
        expect(existsSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current/earful"))).toBe(true);
      });
      await journey.you("download-model", "You press Enter: “Download base”", async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "Speech model: base", { timeout: 30_000 });
      });
      await journey.outcome("model-installed", "The model and its voice activity model are installed; setup moves on", async () => {
        await expect(herdr).toShowInMod(popup, "Speech model: base", { timeout: 30_000 });
        await expect(herdr).toShowInMod(popup, "step:mic");
      });
    });

    test("Checksum failure", async ({ herdr, journey, earful }) => {
      const release = await prepare(earful, { installed: false, badChecksum: true });
      writeLock(herdr, release.lock);
      await journey.note("start-installable", "herdr-voice is installed but not placed; there is no Earful", () => {});
      await openSetup(herdr, journey, "choose-setup-install", "no Earful");
      await journey.check("install-offered", "Setup offers to install the dictation service", async () => {
        await expect(herdr).toShowInMod(popup, "Install the dictation service");
        await expect(herdr).toShowInMod(popup, "Install");
      });
      await journey.you("install-bad", "You press Enter: “Install”", { branch: "checksum differs" }, async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "The download failed verification; nothing was installed", { timeout: 30_000 });
      });
      await journey.outcome("verify-failed", "The download fails verification and nothing is installed", async () => {
        await expect(herdr).toShowInMod(popup, "The download failed verification; nothing was installed", { timeout: 30_000 });
        expect(existsSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current"))).toBe(false);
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
      await journey.check("install-offered", "Setup offers to install the dictation service", async () => {
        await expect(herdr).toShowInMod(popup, "Install the dictation service");
        await expect(herdr).toShowInMod(popup, "Install");
      });
      await journey.you("install-unreachable", "You press Enter: “Install”", { branch: "download fails" }, async () => {
        await herdr.key("Return");
        await expect(herdr).toShowInMod(popup, "The download failed", { timeout: 30_000 });
      });
      await journey.outcome("download-failed", "The download fails; nothing is installed and Install is offered again", async () => {
        await expect(herdr).toShowInMod(popup, "The download failed", { timeout: 30_000 });
        await expect(herdr).toShowInMod(popup, "Install");
        expect(existsSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current"))).toBe(false);
      });
    });
  });

  test.describe("skipping the mic", () => {
    test.use({ journeyOptions: { earful: true } });

    test("Skip, use the key", async ({ herdr, journey, earful }) => {
      await prepare(earful);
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
      await journey.you("close-setup", "You close setup with Esc and press Ctrl+Space in the agent's pane", async () => {
        await herdr.key("Escape");
        await expect(herdr).not.toShowOverlay(mod);
        await herdr.do("pane.focus", { terminal });
        await herdr.key("space", "Control_L");
      });
      await journey.you("finish-key-only", "You read the sentence and press Ctrl+Space again", async () => {
        // Recording takes a moment to start; the scripted text does not depend on how long it records.
        await new Promise((r) => setTimeout(r, 1500));
        await herdr.key("space", "Control_L");
      });
      await journey.outcome("key-only-inserted", "The text is in the agent's input, not sent", async () => {
        await expect(herdr).toShowInTerminal(terminal, `> ${sentence}`);
        await expect(herdr).not.toShowInTerminal(terminal, "sent:");
      });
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

  test.describe("practice without sound", () => {
    test.use({ journeyOptions: { ...options } });

    test("Practice not heard", async ({ herdr, journey, earful }) => {
      await prepare(earful, { silent: true });
      await journey.note("start-placed", "Earful, a model, the key and the mic are there; only the practice is left", async () => {
        await expect(herdr).toShowInMod(mod, "mic");
      });
      await openSetup(herdr, journey, "choose-setup-practice", "not practised", "open-palette-placed");
      await journey.check("practice-offered", "Setup asks you to try it", async () => {
        await expect(herdr).toShowInMod(popup, "step:practice");
      });
      await journey.you("practice-silent", "You press Ctrl+Space and say nothing", () => herdr.key("space", "Control_L"));
      await journey.outcome("cant-hear", "After 4 seconds of silence setup says it can't hear you and lists the microphones", async () => {
        await expect(herdr).toShowInMod(popup, "We can't hear you. Pick the microphone you speak into:", { timeout: 15_000 });
        await expect(herdr).toShowInMod(popup, "practice:flat");
      });
    });
  });
});
