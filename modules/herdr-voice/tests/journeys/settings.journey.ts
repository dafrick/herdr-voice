// Journey J1.6 "Settings and the mic" (add-voice-dictation tasks 7.12 to 7.14, from the owner's acceptance of
// rc.1; herdr-app-ui spec "Result and settings popup", "Mod places the mic on request", "Control without the mic",
// "Readable words on the control"). Earful in test mode with a tone as the microphone, and the fixture's model
// catalogue (base installed).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, waitMs } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr, ScriptModel, Transcript } from "../../../../scripts/journeys/journey.ts";
import { agentReady, breakScript, expectNoDialog, expectSlot, floatBounds, mod, newService, openAgent, openSettings, openSetup, options, popup, servicePid } from "./helpers.ts";

// Setup has ended, as for anyone who uses the popup's settings: the palette entry opens them, not setup.
test.use({ journeyOptions: { ...options, shared: { "herdr-voice.setup-done": true } } });

/**
 * Earful with a tone from a microphone named "Built-in Microphone", and `text` as what is said. `models` replaces
 * the fixture's catalogue (base and the voice activity model installed); `transcript` the scripted transcription;
 * `gpu`: `hello` lists the GPU among its backends, as a release does (it still runs on the CPU).
 */
async function start(earful: Earful, text: string, { models, transcript, gpu }: { models?: ScriptModel[]; transcript?: Transcript; gpu?: boolean } = {}) {
  await earful.start({
    ...(gpu ? { gpu_support: true } : {}),
    audio: { source: "wav", path: earful.writeTone(120), device: "Built-in Microphone" },
    transcripts: [transcript ?? { result: "text", text, delay_ms: 300 }],
    clipboard: { to: "file", path: "clipboard.txt" },
    ...(models ? { models } : {}),
  });
}

/** The fixture's catalogue with base and the voice activity model installed; `hold` and `broken` name models. */
async function catalogue(earful: Earful, { hold = [], broken = [] }: { hold?: string[]; broken?: string[] } = {}): Promise<ScriptModel[]> {
  const release = await earful.serveRelease({ tarball: false, hold });
  for (const m of release.models.filter((m) => m.id === "base" || m.vad)) earful.installModel(m);
  return release.models.map((m) => (broken.includes(m.id) ? { ...m, url: `${release.base}/models/missing.bin` } : m));
}

/**
 * The close button ("Esc") of the settings the palette opens, in window pixels: herdr centres that dialog. It is at
 * (718, 136) in the 1100 px wide screenshots of the 1280 px wide window.
 */
const CLOSE_BUTTON = [836, 158] as const;

/**
 * The same dialog's "Clear" button under the last result: its centre, at (671, 284) in the screenshots. (671, 270)
 * was its top edge, which a taller settings body (add-backend-setting's "Run on") moved out from under the click.
 */
const CLEAR_BUTTON = [781, 330] as const;

/** Opens the popup with a right-click on the mic, as a person does. */
async function rightClickMic(herdr: Herdr): Promise<void> {
  const [x, y, w, h] = await floatBounds(herdr);
  await herdr.click(Math.round(x + w / 2), Math.round(y + h / 2), 3);
  await expect(herdr).toShowOverlay(mod);
  await new Promise((r) => setTimeout(r, 500));
}

/** Waits past mod/lib/earful.js RECONNECT_AFTER_MS, so the connection counts as one that worked a while. */
const settle = () => new Promise((r) => setTimeout(r, 5_500));

/** A layout's title, from the file herdr keeps it in (empty until it is there). */
function layoutTitle(herdr: Herdr, name: string): string {
  try {
    return (JSON.parse(readFileSync(join(herdr.home, "layouts", `${name}.json`), "utf8")) as { title?: string }).title ?? "";
  } catch {
    return "";
  }
}

/** Waits until Earful's config.toml sets `key` to `value` (a string, or a number such as `limit_s`). */
async function savedAs(herdr: Herdr, earful: Earful, key: string, value: string | number): Promise<void> {
  const file = join(earful.env().XDG_CONFIG_HOME!, "earful", "config.toml");
  const read = () => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  await herdr.waitFor(() => read().split("\n").some((l) => l.replace(/\s/g, "") === `${key}=${JSON.stringify(value)}`), waitMs, `config.toml to set ${key} = ${JSON.stringify(value)}`);
}

/** What Save says when it fails for a reason the person can do nothing about (mod/lib/settings.js). */
const SAVE_FAILED = "Couldn't save the settings; try again";

/** What a failed layout change says (popup.js placeMic); the mod's own reasons add theirs after a colon. */
const LAYOUT_FAILED = "Couldn't change the layout; try again";

/**
 * The settings' recording limit once their body is scrolled to the end, in window pixels: at (550, 526) in the
 * screenshots.
 */
const LIMIT_FIELD = [640, 612] as const;

/** The same dialog's Save, at the bottom right: at (697, 570) in the screenshots. */
const SAVE_BUTTON = [811, 663] as const;

/** Scrolls the settings to the end, clicks into the recording limit and replaces what it holds with `text`. */
async function typeLimit(herdr: Herdr, text: string): Promise<void> {
  for (let i = 0; i < 10; i++) await herdr.click(LIMIT_FIELD[0], 465, 5);
  await herdr.click(...LIMIT_FIELD);
  await herdr.key("a", "Control_L");
  await herdr.type(text);
  await expect(herdr).toShowInMod(popup, `limit:${text}`);
}

test.describe("J1.6 Settings and the mic", () => {
  test("Unsaved settings", async ({ herdr, journey, earful }) => {
    await start(earful, "Unused");
    await agentReady(herdr, journey);
    await journey.you("open-settings", "You open the settings from the palette", { branch: "unsaved settings" }, () => openSettings(herdr));
    await journey.check("nothing-unsaved", "The language is “Auto-detect”; Save is off, since nothing is unsaved", async () => {
      await expect(herdr).toShowInMod(popup, "language:Auto-detect");
      await expect(herdr).toShowInMod(popup, "Save (nothing unsaved)");
    });
    await journey.you("open-languages", "You press G to change the language", () => herdr.key("g"));
    await journey.check("languages", "The languages are listed by name, the common ones first", async () => {
      await expect(herdr).toShowInMod(popup, "on:lang:Auto-detect");
      await expect(herdr).toShowInMod(popup, "lang:English");
      await expect(herdr).toShowInMod(popup, "lang:German");
      await expect(herdr).toShowInMod(popup, "lang:Yoruba");
    });
    await journey.you("pick-german", "You press ↓ twice and Enter: German", async () => {
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "language:German");
    });
    await journey.check("german-unsaved", "The language is German, not saved yet: Save is on", async () => {
      await expect(herdr).toShowInMod(popup, "language:German");
      await expect(herdr).toShowInMod(popup, "Save");
    });
    await journey.you("click-beside", "You click beside the popup, on the terminal", () => herdr.click(1000, 300));
    await journey.outcome("save-changes", "The popup stays, with German, and asks “Save changes?” with Save, Discard and Keep editing", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Save changes?");
      await expect(herdr).toShowInMod(popup, "confirm:Save");
      await expect(herdr).toShowInMod(popup, "confirm:Discard");
      await expect(herdr).toShowInMod(popup, "confirm:Keep editing");
      await expect(herdr).toShowInMod(popup, "language:German");
    });
    await journey.you("keep-editing", "You press Esc: that means “Keep editing”", () => herdr.key("Escape"));
    await journey.check("still-editing", "The popup is still there with German, unsaved", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).not.toShowInMod(popup, "Save changes?");
      await expect(herdr).toShowInMod(popup, "language:German");
    });
    await journey.you("escape-unsaved", "You press Esc to close the popup", () => herdr.key("Escape"));
    await journey.outcome("asked-again", "The popup asks “Save changes?” again", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Save changes?");
      await expect(herdr).toShowInMod(popup, "language:German");
    });
    await journey.you("save-on-close", "You press Enter: “Save”", () => herdr.key("Return"));
    await journey.outcome("saved-on-close", "The setting is saved and the popup closes", async () => {
      await expectNoDialog(herdr);
      await savedAs(herdr, earful, "language", "de");
    });
    await journey.you("change-again", "You open the settings again, press G, ↑ and Enter: English", { branch: "discard" }, async () => {
      await openSettings(herdr);
      await expect(herdr).toShowInMod(popup, "language:German");
      await herdr.key("g");
      await herdr.key("Up");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "language:English");
    });
    await journey.you("palette-again", "You choose “Voice: settings” in the palette again, which closes the popup", () => herdr.do(`${mod}.popup`));
    await journey.outcome("asked-palette", "The popup comes back with English and asks “Save changes?”", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Save changes?");
      await expect(herdr).toShowInMod(popup, "language:English");
    });
    await journey.you("keep-editing-palette", "You press Esc: “Keep editing”", () => herdr.key("Escape"));
    await journey.you("close-button", "You click the popup's close button, “Esc”", async () => {
      await expect(herdr).not.toShowInMod(popup, "Save changes?");
      await herdr.click(...CLOSE_BUTTON);
    });
    await journey.outcome("asked-in-place", "The popup asks “Save changes?” where it is", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Save changes?");
      await expect(herdr).toShowInMod(popup, "language:English");
    });
    await journey.you("discard", "You press D: “Discard”", () => herdr.key("d"));
    await journey.outcome("discarded-change", "The popup closes; the language stays German", async () => {
      await expectNoDialog(herdr);
      await savedAs(herdr, earful, "language", "de");
    });
  });

  test("Run setup again with unsaved settings", async ({ herdr, journey, earful }) => {
    await start(earful, "Unused");
    await agentReady(herdr, journey);
    await journey.you("german-then-setup", "You open the settings, pick German (G, ↓ twice, Enter) and press S: “Run setup again”", { branch: "setup again" }, async () => {
      await openSettings(herdr);
      await herdr.key("g");
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "language:German", { keep: true });
      await herdr.key("s");
    });
    await journey.outcome("setup-asks", "The popup asks “Save changes?” before setup takes its place", async () => {
      await expect(herdr).toShowInMod(popup, "Save changes?");
      await expect(herdr).toShowInMod(popup, "confirm:Discard");
    });
    await journey.you("discard-for-setup", "You press D: “Discard”", () => herdr.key("d"));
    await journey.outcome("setup-after-discard", "Setup runs, in the popup's place; German was not saved", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "view:dialog");
      await expect(herdr).not.toShowInMod(popup, "Save changes?");
      const file = join(earful.env().XDG_CONFIG_HOME!, "earful", "config.toml");
      let text = "";
      try {
        text = readFileSync(file, "utf8");
      } catch {
        // No config written: nothing was saved.
      }
      expect(text).not.toContain('"de"');
    });
  });

  test("Buttons say they worked", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
    await start(earful, "Copy me");
    const terminal = await agentReady(herdr, journey);
    await journey.you("dictate-for-result", "You dictate “Copy me” with Ctrl+Space", async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "recording", { keep: true });
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInTerminal(terminal, "> Copy me");
    });
    await journey.you("open-result", "You open the settings from the palette", { branch: "feedback" }, () => openSettings(herdr));
    await journey.you("copy", "You press C: “Copy”", async () => {
      await herdr.key("c");
      // The step's picture waits for the copy, so it never shows Copy and Copied ✓ by turns.
      await expect(herdr).toShowInMod(popup, "Copied ✓ · clears in 5 min", { keep: true });
    });
    await journey.outcome("copied", "The button says “Copied ✓ · clears in 5 min”; the text is on the clipboard", async () => {
      await expect(herdr).toShowInMod(popup, "Copied ✓ · clears in 5 min");
      await expect(herdr).not.toShowInMod(popup, "Copied to clipboard");
      await expect(herdr).not.toShowInMod(popup, "Couldn't copy");
      expect(earful.clipboard()).toBe("Copy me");
    });
    await journey.check("copy-back", "Then it says “Copy” again", async () => {
      await expect(herdr).toShowInMod(popup, "Copy");
      await expect(herdr).not.toShowInMod(popup, "Copied ✓ · clears in 5 min");
    });
    await journey.you("pick-and-save", "You pick English as the language and press Enter: “Save”", async () => {
      await herdr.key("g");
      await herdr.key("Down");
      await herdr.key("Return");
      // keep: a release after this step would end "Saved ✓" before the next step sees it.
      await expect(herdr).toShowInMod(popup, "language:English", { keep: true });
      await herdr.key("Return");
      // The step's picture waits for the save, so it never shows Save and Saved ✓ by turns.
      await expect(herdr).toShowInMod(popup, "Saved ✓", { keep: true });
    });
    await journey.outcome("saved", "The button says “Saved ✓”, and the language is saved", async () => {
      await expect(herdr).toShowInMod(popup, "Saved ✓");
      await expect(herdr).not.toShowInMod(popup, SAVE_FAILED);
      await savedAs(herdr, earful, "language", "en");
    });
    await journey.check("save-off", "Then Save is off again: nothing is unsaved", async () => {
      await expect(herdr).toShowInMod(popup, "Save (nothing unsaved)");
    });
    await journey.you("clear", "You click “Clear”", () => herdr.click(...CLEAR_BUTTON));
    await journey.outcome("cleared", "The last result is gone: “Nothing dictated yet”", async () => {
      await expect(herdr).toShowInMod(popup, "no result");
      await expect(herdr).not.toShowInMod(popup, "result:Copy me");
    });
  });

  test("Save several settings at once", async ({ herdr, journey, earful }) => {
    // The owner's rc.2 trial: a model downloaded from the list, another language and a new limit, then Save.
    await start(earful, "Unused");
    await agentReady(herdr, journey);
    await journey.you("download-small-first", "You open the settings, press M, ↓ twice and Enter: small, which is not installed", { branch: "save several" }, async () => {
      await openSettings(herdr);
      await herdr.key("m");
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
    });
    await journey.outcome("small-ready", "small is downloaded, checked and used from now on", async () => {
      await expect(herdr).toShowInMod(popup, "model:small", { timeout: 2 * waitMs });
      await savedAs(herdr, earful, "model", "small");
    });
    await journey.you("german-and-limit", "You pick German (G, ↓ twice, Enter), then scroll down, click the recording limit and type 120", async () => {
      await herdr.key("g");
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "language:German");
      await typeLimit(herdr, "120");
    });
    await journey.check("several-unsaved", "German and 120 seconds wait for Save: Save is on", async () => {
      await expect(herdr).toShowInMod(popup, "Save");
    });
    await journey.you("click-save", "You click “Save”", async () => {
      await herdr.click(...SAVE_BUTTON);
      // The step's picture waits for the save, so it never shows Save and Saved ✓ by turns.
      await expect(herdr).toShowInMod(popup, "Saved ✓", { keep: true });
    });
    await journey.outcome("saved-several", "Save says “Saved ✓” and the settings stay open, with no error; German and 120 seconds are saved", async () => {
      await expect(herdr).toShowInMod(popup, "Saved ✓");
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).not.toShowInMod(popup, SAVE_FAILED);
      await savedAs(herdr, earful, "language", "de");
      await savedAs(herdr, earful, "limit_s", 120);
      await savedAs(herdr, earful, "model", "small");
    });
  });

  test("Run on the CPU", async ({ herdr, journey, earful }) => {
    // add-backend-setting: a GPU slower than the CPU. Earful in test mode runs on the CPU, so the line under "Run on"
    // says so before and after; what changes is the setting, and the service that restarts to apply it.
    await start(earful, "Unused", { gpu: true });
    await agentReady(herdr, journey);
    await journey.you("open-settings-run-on", "You open the settings from the palette and scroll down to “Run on”", { branch: "run on" }, async () => {
      await openSettings(herdr);
      for (let i = 0; i < 10; i++) await herdr.click(LIMIT_FIELD[0], 465, 5);
    });
    await journey.check("run-on-automatic", "“Run on” says Automatic, and the line under it what Earful runs on now", async () => {
      await expect(herdr).toShowInMod(popup, "run-on:Automatic");
      await expect(herdr).toShowInMod(popup, "Now on the CPU");
    });
    const oldPid = servicePid(earful);
    if (!oldPid) throw new Error("no service runs");
    await journey.you("pick-cpu", "You press O, ↓ and Enter: CPU", async () => {
      await herdr.key("o");
      await expect(herdr).toShowInMod(popup, "run-on-row:GPU");
      await herdr.key("Down");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "run-on:CPU");
    });
    await journey.you("save-run-on", "You press Enter: “Save”", async () => {
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "Saved ✓", { keep: true });
    });
    await journey.outcome("restarted-on-cpu", "CPU is saved, Earful restarts to apply it, and the settings connect again showing CPU", async () => {
      await savedAs(herdr, earful, "backend", "cpu");
      await newService(herdr, earful, oldPid);
      await expect(herdr).toShowInMod(popup, "run-on:CPU");
      await expect(herdr).toShowInMod(popup, "Now on the CPU");
      await expect(herdr).not.toShowInMod(popup, "Restarting Earful…");
      await expect(herdr).not.toShowInMod(popup, SAVE_FAILED);
      await expect(herdr).not.toShowInMod(popup, "Couldn't reach Earful");
    });
  });

  test("Run on, and Earful does not come back", async ({ herdr, journey, earful }) => {
    // Review of #132: a restart whose new service does not start ends in the usual error state, never in
    // "Restarting Earful…" for good.
    await start(earful, "Unused", { gpu: true });
    await agentReady(herdr, journey);
    await journey.you("pick-cpu-again", "You open the settings, scroll down and pick CPU (O, ↓, Enter)", { branch: "run on, no restart" }, async () => {
      await openSettings(herdr);
      for (let i = 0; i < 10; i++) await herdr.click(LIMIT_FIELD[0], 465, 5);
      await herdr.key("o");
      await herdr.key("Down");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "run-on:CPU");
    });
    let mend = () => {};
    await journey.you("save-cannot-restart", "You press Enter: “Save”; this time Earful can't start again", async () => {
      mend = breakScript(herdr);
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "Retry", { keep: true });
    });
    await journey.outcome("restart-failed", "CPU is saved; the popup says “Couldn't reach Earful”, with Retry, and no longer “Restarting Earful…”", async () => {
      await savedAs(herdr, earful, "backend", "cpu");
      await expect(herdr).toShowInMod(popup, "Couldn't reach Earful: it didn't start");
      await expect(herdr).not.toShowInMod(popup, "Restarting Earful…");
    });
    await journey.you("retry-after-restart", "Whatever stopped it is fixed; you press Enter: “Retry”", async () => {
      mend();
      await herdr.key("Return");
    });
    await journey.outcome("on-cpu-after-retry", "Earful runs again, on the CPU, and the settings show CPU", async () => {
      await expect(herdr).not.toShowInMod(popup, "Retry");
      await expect(herdr).toShowInMod(popup, "run-on:CPU");
      await expect(herdr).toShowInMod(popup, "Now on the CPU");
      expect(servicePid(earful)).not.toBeNull();
    });
  });

  // isolate-speech-engine design 9, task 4.8: the GPU engine crashes during a dictation; Earful transcribes it again on
  // the CPU, saves "Run on" = CPU, and says so.
  const crashingGpu = (gate?: string) => ({
    devices: [{ kind: "vulkan", name: "Vulkan0", description: "Scripted GPU" }],
    faults: [{ at: "run" as const, fault: "abort" as const }],
    ...(gate ? { start_until: gate } : {}),
  });

  test("The GPU engine crashes", async ({ herdr, journey, earful }) => {
    await earful.start({
      gpu_support: true,
      gpu_worker: crashingGpu(),
      audio: { source: "wav", path: earful.writeTone(120), device: "Built-in Microphone" },
      transcripts: [{ result: "text", text: "Said on the CPU", delay_ms: 300 }],
      clipboard: { to: "file", path: "clipboard.txt" },
    });
    const terminal = await agentReady(herdr, journey);
    await journey.you("dictate-gpu-crash", "You press Ctrl+Space, speak, and press it again; the GPU engine crashes", { branch: "GPU crash" }, async () => {
      await herdr.key("space", "Control_L");
      // Kept: the end of this step must not release the note the crash brings meanwhile.
      await expect(herdr).toShowInMod(mod, "recording", { keep: true });
      await herdr.key("space", "Control_L");
    });
    await journey.outcome("gpu-crashed", "The text still arrives, transcribed again on the CPU; the mic says “GPU crashed · now on CPU”, with Settings", async () => {
      await savedAs(herdr, earful, "backend", "cpu");
      await expect(herdr).toShowInTerminal(terminal, "> Said on the CPU");
      await expect(herdr).toShowInMod(mod, "GPU crashed · now on CPU");
      await expect(herdr).toShowInMod(mod, "Settings");
    });
    await journey.you("open-settings-after-crash", "You open the settings", () => openSettings(herdr));
    await journey.outcome("note-after-crash", "Under the last result: the GPU engine crashed, Earful now runs on the CPU, and how to switch back", async () => {
      await expect(herdr).toShowInMod(popup, "The GPU engine crashed, so Earful now runs on the CPU. You can switch back under Run on.");
    });
    await journey.you("scroll-to-run-on", "You scroll down to “Run on”", async () => {
      for (let i = 0; i < 10; i++) await herdr.click(LIMIT_FIELD[0], 465, 5);
    });
    await journey.check("run-on-cpu-after-crash", "“Run on” says CPU, saved for the next starts too", async () => {
      await expect(herdr).toShowInMod(popup, "run-on:CPU");
      await expect(herdr).toShowInMod(popup, "Now on the CPU");
    });
  });

  test("The GPU engine crashes while the settings are open", async ({ herdr, journey, earful }) => {
    // The popup was opened before the crash, showing Automatic: it reads the settings again, so a Save from it
    // cannot put the GPU back.
    await earful.start({
      gpu_support: true,
      gpu_worker: crashingGpu("gpu-starts"),
      audio: { source: "wav", path: earful.writeTone(120), device: "Built-in Microphone" },
      transcripts: [{ result: "text", text: "Said on the CPU", delay_ms: 300 }],
      clipboard: { to: "file", path: "clipboard.txt" },
    });
    const terminal = await agentReady(herdr, journey);
    await journey.you("dictate-then-settings", "You dictate, and open the settings while it transcribes", { branch: "GPU crash, settings open" }, async () => {
      await herdr.key("space", "Control_L");
      // Kept: the end of this step must not release the note the crash brings meanwhile.
      await expect(herdr).toShowInMod(mod, "recording", { keep: true });
      await herdr.key("space", "Control_L");
      await openSettings(herdr);
      for (let i = 0; i < 10; i++) await herdr.click(LIMIT_FIELD[0], 465, 5);
    });
    await journey.check("run-on-automatic-before-crash", "“Run on” says Automatic", async () => {
      await expect(herdr).toShowInMod(popup, "run-on:Automatic");
    });
    await journey.service("gpu-crashes-settings-open", "The GPU engine starts, and crashes", () => earful.release("gpu-starts"));
    await journey.outcome("settings-follow-crash", "The text arrives; the mic says “GPU crashed · now on CPU”, and the open settings now say CPU", async () => {
      await savedAs(herdr, earful, "backend", "cpu");
      await expect(herdr).toShowInTerminal(terminal, "> Said on the CPU");
      await expect(herdr).toShowInMod(popup, "run-on:CPU");
      await expect(herdr).toShowInMod(mod, "GPU crashed · now on CPU");
    });
    await journey.you("scroll-up-after-crash", "You scroll up to the last result", async () => {
      for (let i = 0; i < 10; i++) await herdr.click(LIMIT_FIELD[0], 465, 4);
    });
    await journey.check("note-in-open-settings", "Under it: the GPU engine crashed, Earful now runs on the CPU, and how to switch back", async () => {
      await expect(herdr).toShowInMod(popup, "The GPU engine crashed, so Earful now runs on the CPU. You can switch back under Run on.");
    });
    await journey.you("save-after-crash", "You change the recording limit to 90 and press Enter", async () => {
      await typeLimit(herdr, "90");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "Saved ✓", { keep: true });
    });
    await journey.outcome("saved-keeps-cpu", "90 seconds is saved, and “Run on” stays CPU: the Save did not put the GPU back", async () => {
      await savedAs(herdr, earful, "limit_s", 90);
      await savedAs(herdr, earful, "backend", "cpu");
      await expect(herdr).toShowInMod(popup, "run-on:CPU");
    });
  });

  test("Run on without GPU support", async ({ herdr, journey, earful }) => {
    // Review of #132: an Earful built without GPU support (Nix, development) offers no choice that can't work.
    await start(earful, "Unused");
    await agentReady(herdr, journey);
    await journey.you("open-settings-no-gpu", "You open the settings and scroll down to “Run on”", { branch: "run on, no GPU support" }, async () => {
      await openSettings(herdr);
      for (let i = 0; i < 10; i++) await herdr.click(LIMIT_FIELD[0], 465, 5);
    });
    await journey.check("cpu-only", "“Run on” says CPU, as this Earful has no GPU support, and O opens no list", async () => {
      await expect(herdr).toShowInMod(popup, "run-on:CPU (this Earful has no GPU support)");
      await herdr.key("o");
      await expect(herdr).not.toShowInMod(popup, "run-on-row:GPU");
    });
  });

  test("Save while a model downloads", async ({ herdr, journey, earful }) => {
    // small's download stops half-way and stays under way, as a slow one does.
    await start(earful, "Unused", { models: await catalogue(earful, { hold: ["small"] }) });
    await agentReady(herdr, journey);
    await journey.you("pick-small-and-german", "You open the settings, pick small (M, ↓ twice, Enter), then German (G, ↓ twice, Enter)", { branch: "save while downloading" }, async () => {
      await openSettings(herdr);
      await herdr.key("m");
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "Cancel download");
      await herdr.key("g");
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "language:German");
    });
    await journey.you("save-downloading", "You press Enter: “Save”", async () => {
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "Saved ✓", { keep: true });
    });
    await journey.outcome("saved-downloading", "Save says “Saved ✓” with no error; German is saved, and small goes on downloading", async () => {
      await expect(herdr).toShowInMod(popup, "Saved ✓");
      await expect(herdr).not.toShowInMod(popup, SAVE_FAILED);
      await expect(herdr).toShowInMod(popup, "Cancel download");
      await expect(herdr).toShowInMod(popup, "model:base");
      await savedAs(herdr, earful, "language", "de");
    });
  });

  test("Enter in the recording limit saves", async ({ herdr, journey, earful }) => {
    await start(earful, "Unused");
    await agentReady(herdr, journey);
    await journey.you("open-settings-limit", "You open the settings from the palette", { branch: "Enter in a field" }, () => openSettings(herdr));
    await journey.you("type-limit-too-long", "You scroll down, click the recording limit, type 5000 and press Enter", async () => {
      await typeLimit(herdr, "5000");
      await herdr.key("Return");
    });
    await journey.outcome("limit-refused", "Earful refuses it; the popup says why in plain words, and nothing is saved", async () => {
      await expect(herdr).toShowInMod(popup, "The recording limit is 5000; it must be between 1 and 1800 seconds");
      await expect(herdr).toShowInMod(popup, "Save");
    });
    await journey.you("type-limit", "You type 90 instead", async () => {
      await herdr.key("a", "Control_L");
      await herdr.type("90");
      await expect(herdr).toShowInMod(popup, "limit:90");
    });
    await journey.you("enter-in-limit", "You press Enter, still in the field", async () => {
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "Saved ✓", { keep: true });
    });
    await journey.outcome("saved-from-field", "Save says “Saved ✓”, with no error; 90 seconds is saved", async () => {
      await expect(herdr).toShowInMod(popup, "Saved ✓");
      await expect(herdr).not.toShowInMod(popup, SAVE_FAILED);
      await expect(herdr).not.toShowInMod(popup, "The recording limit is 5000; it must be between 1 and 1800 seconds");
      await expect(herdr).toShowInMod(popup, "limit:90");
      await savedAs(herdr, earful, "limit_s", 90);
    });
  });

  test("Every model size", async ({ herdr, journey, earful }) => {
    await start(earful, "Unused");
    await agentReady(herdr, journey);
    await journey.you("open-models", "You open the settings from the palette and press M to change the model", { branch: "model" }, async () => {
      await openSettings(herdr);
      await herdr.key("m");
    });
    await journey.check("models", "Every model is listed with its download size; base is installed", async () => {
      await expect(herdr).toShowInMod(popup, "model:base");
      await expect(herdr).toShowInMod(popup, "model-row:base · 300 kB · installed");
      await expect(herdr).toShowInMod(popup, "model-row:tiny · 120 kB");
      await expect(herdr).toShowInMod(popup, "model-row:small · 500 kB");
      await expect(herdr).not.toShowInMod(popup, "model-row:silero · 40 kB");
    });
    await journey.you("pick-small", "You press ↓ twice and Enter: small, not installed", async () => {
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
    });
    await journey.outcome("small-installed", "small is downloaded, checked and used from now on", async () => {
      await expect(herdr).toShowInMod(popup, "model:small", { timeout: 2 * waitMs });
      await savedAs(herdr, earful, "model", "small");
      await expect(herdr).toShowInMod(popup, "Save (nothing unsaved)");
    });
    await journey.you("open-models-again", "You press M again", () => herdr.key("m"));
    await journey.check("small-listed", "small is installed now", async () => {
      await expect(herdr).toShowInMod(popup, "model-row:small · 500 kB · installed");
      await expect(herdr).toShowInMod(popup, "on:model-row:small · 500 kB · installed");
    });
  });

  test("Cancel a model download", { tag: "@smoke" }, async ({ herdr, journey, earful }) => {
    // small's download stops half-way and stays under way until it is cancelled.
    await start(earful, "Unused", { models: await catalogue(earful, { hold: ["small"] }) });
    await agentReady(herdr, journey);
    await journey.you("pick-small-slow", "You open the settings, press M, ↓ twice and Enter: small", { branch: "cancel the download" }, async () => {
      await openSettings(herdr);
      await herdr.key("m");
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
    });
    await journey.check("downloading", "The model row shows the download's progress, with Cancel; the list stays shut meanwhile", async () => {
      await expect(herdr).toShowInMod(popup, "Downloading small · 50%");
      await expect(herdr).toShowInMod(popup, "Cancel download");
      await herdr.key("m");
      await expect(herdr).not.toShowInMod(popup, "model-row:tiny · 120 kB");
    });
    await journey.you("escape-downloading", "You press Esc to close the popup", () => herdr.key("Escape"));
    await journey.outcome("stop-download", "The popup comes back and asks whether to stop the download", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "Stop downloading small?");
      await expect(herdr).toShowInMod(popup, "confirm:Stop download");
      await expect(herdr).toShowInMod(popup, "confirm:Keep editing");
      await expect(herdr).toShowInMod(popup, "Downloading small · 50%");
    });
    await journey.you("keep-downloading", "You press Esc: “Keep editing”", async () => {
      await herdr.key("Escape");
      await expect(herdr).not.toShowInMod(popup, "Stop downloading small?", { keep: true });
      await expect(herdr).toShowInMod(popup, "Downloading small · 50%", { keep: true });
    });
    await journey.you("cancel-download", "You press C: “Cancel download”", async () => {
      await expect(herdr).not.toShowInMod(popup, "Stop downloading small?");
      await new Promise((r) => setTimeout(r, 500));
      await herdr.key("c");
    });
    await journey.outcome("download-cancelled", "The download stops; base is still the model, small is not installed", async () => {
      await expect(herdr).not.toShowInMod(popup, "Downloading small · 50%");
      // Earful gave the download up: the cancel reached it, not only the popup's state (review of #46, new 4).
      await herdr.waitFor(() => earful.givenUpDownloads().includes("small"), waitMs, "Earful to give up the download of small");
      await expect(herdr).toShowInMod(popup, "model:base");
      await herdr.key("m");
      await expect(herdr).toShowInMod(popup, "model-row:small · 500 kB");
    });
  });

  test("Model download fails", async ({ herdr, journey, earful }) => {
    await start(earful, "Unused", { models: await catalogue(earful, { broken: ["tiny"] }) });
    await agentReady(herdr, journey);
    await journey.you("pick-tiny-broken", "You open the settings, press M, ↓ and Enter: tiny", { branch: "download fails" }, async () => {
      await openSettings(herdr);
      await herdr.key("m");
      await herdr.key("Down");
      await herdr.key("Return");
    });
    await journey.outcome("download-failed", "The popup says the download failed and what to do; base stays the model", async () => {
      await expect(herdr).toShowInMod(popup, "Couldn't download tiny. The download server refused it. Try again later or pick another model.");
      await expect(herdr).toShowInMod(popup, "model:base");
    });
  });

  test("Model locked while dictating", async ({ herdr, journey, earful }) => {
    await start(earful, "Unused");
    await agentReady(herdr, journey);
    await journey.you("dictate-then-models", "You press Ctrl+Space, open the settings, press M, ↓ twice and Enter: small", { branch: "locked" }, async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "recording", { keep: true });
      await openSettings(herdr);
      await herdr.key("m");
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
    });
    await journey.outcome("model-locked", "Nothing is downloaded: the model can change once the dictation ends", async () => {
      await expect(herdr).toShowInMod(popup, "The model can change once the dictation ends");
      await expect(herdr).toShowInMod(popup, "Settings apply once the dictation ends");
      await expect(herdr).not.toShowInMod(popup, "Downloading small · 0%");
      await expect(herdr).toShowInMod(popup, "model:base");
    });
  });

  test("Remove the mic and add it again", async ({ herdr, journey, earful }) => {
    await start(earful, "Without the mic");
    const terminal = await agentReady(herdr, journey);
    await journey.you("open-settings-mic", "You right-click the mic", { branch: "remove the mic" }, () => rightClickMic(herdr));
    await journey.you("remove-mic", "You press R: “Remove the mic”", async () => {
      await herdr.key("r");
      // The step's picture waits for the confirmation.
      await expect(herdr).toShowInMod(popup, "Mic removed ✓ · the key still dictates", { keep: true });
    });
    await journey.outcome("mic-removed", "The mic is gone; the popup says so and offers to add it again", async () => {
      await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
      await expect(herdr).toShowInMod(popup, "Add the mic");
      // Removing takes effect at once, so Save stays off; the footer says it worked.
      await expect(herdr).toShowInMod(popup, "Mic removed ✓ · the key still dictates");
      await expect(herdr).toShowInMod(popup, "Save (nothing unsaved)");
    });
    await journey.you("close-popup-removed", "You close the popup", async () => {
      await herdr.key("Escape");
      await expectNoDialog(herdr);
    });
    await journey.check("removed-note", "Where the mic was, a note says once that the key still dictates", async () => {
      await expectSlot(herdr, "Mic removed · the key still dictates");
    });
    await journey.you("dictate-without-mic", "You press Ctrl+Space in the agent's pane", async () => {
      await herdr.do("pane.focus", { terminal });
      await herdr.key("space", "Control_L");
    });
    await journey.check("control-while-recording", "The control appears at the mic's spot while it records", async () => {
      await expect(herdr).toShowInMod(mod, "recording");
      await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
    });
    await journey.you("finish-without-mic", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
    await journey.outcome("inserted-without-mic", "The text is in the agent's input and the check mark shows", async () => {
      await expect(herdr).toShowInMod(mod, "inserted");
      await expect(herdr).toShowInTerminal(terminal, "> Without the mic");
    });
    await journey.check("hidden-again", "Then nothing is drawn again", async () => {
      await expect(herdr).toShowInMod(mod, "nothing");
      await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
    });
    await journey.you("add-mic-again", "You open the popup from the palette's entry and press A: “Add the mic”", async () => {
      await openSettings(herdr);
      await expect(herdr).toShowInMod(popup, "Add the mic");
      await herdr.key("a");
      await expect(herdr).toShowInMod(popup, "Mic added ✓", { keep: true });
    });
    await journey.outcome("mic-back", "The mic is back at the bottom right, and the popup says so", async () => {
      await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
      await expect(herdr).toShowInMod(popup, "Remove the mic");
      await expect(herdr).toShowInMod(popup, "Mic added ✓");
    });
  });

  test.describe("on herdr's own layout without a copy of the mic", () => {
    // herdr starts on its own layout and no copy of the mod runs there (it was shown before setup, or before this
    // version): only "Add the mic" changes it. A switch from a layout with the mic gives it the slot instead (J1.8).
    test.use({ journeyOptions: { earful: true, shared: { "herdr-voice.setup-done": true } } });

    test("Remove and add the mic on Herdr's own layout", async ({ herdr, journey, earful }) => {
      await start(earful, "On the copy");
      let terminal = "";
      await journey.note("start-main", "herdr shows its own layout, “Herdr”, which has no mic; an agent runs", async () => {
        await herdr.do("layout.switch", { name: "main" });
        await expect(herdr).toShowLayout("main");
        terminal = await openAgent(herdr);
      });
      // No copy of the mod runs here, so herdr runs only the palette's "Voice: setup" (add-uninstall design 6).
      await journey.you("open-settings-main", "You open the palette and choose “Voice: setup”", { branch: "Herdr's own layout" }, async () => {
        await herdr.key("p", "Control_L", "Shift_L");
        await herdr.type("Voice: setup");
        await herdr.key("Return");
        await expect(herdr).toShowOverlay(mod);
      });
      await journey.check("main-no-mic", "“Herdr” has no mic; setup is at its mic step", async () => {
        await expect(herdr).not.toShowFloat("herdr-voice-mic");
        await expect(herdr).toShowInMod(popup, "step:mic");
      });
      await journey.you("add-on-main", "You press Enter: “Make my copy with the mic”", () => herdr.key("Return"));
      await journey.outcome("copy-with-mic", "herdr shows the copy “Herdr + mic” with the mic", async () => {
        await expect(herdr).toShowLayout("main-herdr-voice");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
        await expect(herdr).toShowInMod(popup, "step:practice");
      });
      await journey.you("end-setup-main", "You press S to skip the practice, Enter: “Done”, and open the settings from the palette", async () => {
        await herdr.key("s");
        await expect(herdr).toShowInMod(popup, "step:done");
        await herdr.key("Return");
        await expectNoDialog(herdr);
        await openSettings(herdr);
        await expect(herdr).toShowInMod(popup, "Remove the mic");
      });
      await journey.you("remove-on-copy", "You press R: “Remove the mic”", () => herdr.key("r"));
      await journey.outcome("copy-key-only", "The mic is gone; the copy stays, so the key still dictates", async () => {
        await expect(herdr).toShowLayout("main-herdr-voice");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
        await expect(herdr).toShowInMod(popup, "Add the mic");
        await expect(herdr).not.toShowInMod(popup, LAYOUT_FAILED);
      });
      await journey.you("close-popup-on-copy", "You close the popup", async () => {
        await herdr.key("Escape");
        await expectNoDialog(herdr);
      });
      await journey.check("removed-note-on-copy", "Where the mic was, a note says once that the key still dictates", async () => {
        await expectSlot(herdr, "Mic removed · the key still dictates");
      });
      await journey.you("dictate-on-copy", "You press Ctrl+Space in the agent's pane", async () => {
        await herdr.do("pane.focus", { terminal });
        await herdr.key("space", "Control_L");
      });
      await journey.check("recording-on-copy", "The control appears at the mic's spot while it records", async () => {
        await expectSlot(herdr, "recording");
      });
      await journey.you("finish-on-copy", "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
      await journey.outcome("inserted-on-copy", "The text is in the agent's input, and the check mark shows there", async () => {
        await expect(herdr).toShowInTerminal(terminal, "> On the copy");
        await expectSlot(herdr, "inserted");
      });
      await journey.check("gone-on-copy", "Then the control goes away again", async () => {
        await expect(herdr).toShowInMod(mod, "nothing");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
      });
      await journey.you("add-on-copy", "You open the settings from the palette and press A: “Add the mic”", async () => {
        await openSettings(herdr);
        await herdr.key("a");
      });
      await journey.outcome("copy-mic-back", "The mic is back on the copy", async () => {
        await expect(herdr).toShowLayout("main-herdr-voice");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
        await expect(herdr).toShowInMod(popup, "Remove the mic");
      });
    });
  });

  test("Earful unreachable", async ({ herdr, journey, earful }) => {
    await start(earful, "Unused");
    await agentReady(herdr, journey);
    await journey.you("open-settings-reach", "You open the settings and pick German (G, ↓ twice, Enter), without saving", { branch: "Earful unreachable" }, async () => {
      await openSettings(herdr);
      await herdr.key("g");
      await herdr.key("Down");
      await herdr.key("Down");
      await herdr.key("Return");
      await expect(herdr).toShowInMod(popup, "language:German");
    });
    const first = servicePid(earful);
    await journey.service("earful-killed", "A while later Earful stops all at once (it crashed, or dropped the connection, #47); the popup connects again, which starts it", async () => {
      // Only a connection that worked a while is made again on its own (mod/lib/earful.js RECONNECT_AFTER_MS).
      await settle();
      earful.kill();
      await herdr.waitFor(() => ![null, first].includes(servicePid(earful)), waitMs, "the popup to start Earful again");
    });
    await journey.check("reconnected", "Nothing changed for you: German is still there, not saved yet, and no error", async () => {
      await expect(herdr).toShowInMod(popup, "language:German");
      await expect(herdr).toShowInMod(popup, "Save");
      await expect(herdr).not.toShowInMod(popup, "Retry");
    });
    await journey.you("save-after-reconnect", "You press Enter: “Save”", async () => {
      await herdr.key("Return");
      // The step's picture waits for the save, so it never shows Save and Saved ✓ by turns.
      await expect(herdr).toShowInMod(popup, "Saved ✓", { keep: true });
    });
    await journey.outcome("saved-after-reconnect", "Save goes through the new connection: German is saved", async () => {
      await expect(herdr).toShowInMod(popup, "Saved ✓");
      await savedAs(herdr, earful, "language", "de");
    });
    let mend = () => {};
    await journey.service("earful-gone", "Later Earful stops again, and this time it can't start", async () => {
      mend = breakScript(herdr);
      await settle();
      const pid = servicePid(earful);
      if (pid) process.kill(pid, "SIGKILL");
      await expect(herdr).toShowInMod(popup, "Retry");
    });
    await journey.check("unreachable", "The popup says “Couldn't reach Earful”, with Retry", async () => {
      await expect(herdr).toShowInMod(popup, "Couldn't reach Earful: it didn't start");
      await expect(herdr).toShowInMod(popup, "Retry");
    });
    await journey.you("retry", "Whatever stopped it is fixed; you press Enter: “Retry”", async () => {
      mend();
      await herdr.key("Return");
    });
    await journey.outcome("reached-again", "Earful runs again; the popup has its settings back, no error", async () => {
      await expect(herdr).not.toShowInMod(popup, "Couldn't reach Earful: it didn't start");
      await expect(herdr).not.toShowInMod(popup, "Retry");
      await expect(herdr).toShowInMod(popup, "language:German");
      expect(servicePid(earful)).not.toBeNull();
    });
  });

  test.describe("on herdr's own layout with a stale copy", () => {
    // As on rc.1 after "Remove the mic": herdr shows "Herdr" and no copy of the mod runs.
    test.use({ journeyOptions: { earful: true, shared: { "herdr-voice.setup-done": true } } });

    test("A copy left without the mic", async ({ herdr, journey, earful }) => {
      await start(earful, "Unused");
      await journey.note("stale-copy", "An earlier version left your copy “Herdr + mic” (main-mic) without the mic; herdr's own “Herdr” is shown", { branch: "copy left without the mic" }, async () => {
        await herdr.do("layout.switch", { name: "main" });
        await expect(herdr).toShowLayout("main");
        await herdr.do("layout.clone", { name: "main", as: "main-mic" });
        await expect(herdr).toShowLayout("main-mic");
        // As 0.1.4's "Remove the mic" left it: the copy's title, no mic.
        const file = join(herdr.home, "layouts", "main-mic.json");
        writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), title: "Herdr + mic" }, null, 2)}\n`);
        await herdr.waitFor(() => layoutTitle(herdr, "main-mic") === "Herdr + mic", waitMs, "the copy's title to be “Herdr + mic”");
        await herdr.do("layout.switch", { name: "main" });
        await expect(herdr).toShowLayout("main");
      });
      await openSetup(herdr, journey, "choose-setup-stale", undefined, "open-palette-stale");
      await journey.check("no-mic-here", "No error: setup's mic step offers to add the mic", async () => {
        await expect(herdr).toReportNoErrors();
        await expect(herdr).toShowInMod(popup, "step:mic");
      });
      await journey.you("add-to-copy", "You press Enter: the mic step's button", () => herdr.key("Return"));
      await journey.outcome("copy-mended", "herdr switches to your older copy, the mic is on it, and Settings name it “Herdr + mic”", async () => {
        await expect(herdr).toShowLayout("main-mic");
        await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
        await herdr.waitFor(() => layoutTitle(herdr, "main-mic") === "Herdr + mic", waitMs, "the copy's title to be “Herdr + mic”");
        await expect(herdr).toReportNoErrors();
      });
    });
  });

  test.describe("in the dark theme", () => {
    // docs/settings.png, for the README: the popup with a last result, in herdr's dark theme, as herdr.dev is dark.
    const picture = { file: "docs/settings.png", kind: "still", step: "open-result-dark", crop: { x: 340, y: 104, width: 420, height: 500 } } as const;
    test.use({ journeyOptions: { ...options, shared: { "herdr-voice.setup-done": true }, appearance: "dark", pictures: [picture] } });

    test("Last result in the dark theme", async ({ herdr, journey, earful }) => {
      await start(earful, "Copy me");
      let terminal = "";
      await journey.note("start-result-dark", "An agent runs, in herdr's dark theme; the mic sits at the bottom right", async () => {
        terminal = await openAgent(herdr);
      });
      await journey.you("dictate-for-result-dark", "You dictate “Copy me” with Ctrl+Space", { branch: "dark theme" }, async () => {
        await herdr.key("space", "Control_L");
        await expect(herdr).toShowInMod(mod, "recording", { keep: true });
        await herdr.key("space", "Control_L");
        await expect(herdr).toShowInTerminal(terminal, "> Copy me");
      });
      await journey.you("open-result-dark", "You open the settings from the palette", async () => {
        await openSettings(herdr);
        await expect(herdr).toShowInMod(popup, "result:Copy me");
      });
      await journey.outcome("result-dark", "The settings show the last result, and read in the dark theme", async () => {
        await expect(herdr).toShowInMod(popup, "result:Copy me");
      });
    });

    test("Words in the dark theme", async ({ herdr, journey, earful }) => {
      await earful.start({
        audio: { source: "wav", path: earful.writeTone(120), device: "Built-in Microphone" },
        transcripts: [{ result: "text", text: "In the dark", delay_ms: 300, until: "transcribed" }, { result: "no_speech", delay_ms: 300 }],
      });
      // Steps of their own: shared steps must look alike in every path, and this one is dark.
      let terminal = "";
      await journey.note("start-dark", "An agent runs, in herdr's dark theme; the mic sits at the bottom right", async () => {
        terminal = await openAgent(herdr);
      });
      await journey.you("dictate-dark", "You dictate with Ctrl+Space, twice", { branch: "dark theme" }, async () => {
        await herdr.key("space", "Control_L");
        await expect(herdr).toShowInMod(mod, "recording", { keep: true });
        await herdr.key("space", "Control_L");
        await expect(herdr).toShowInMod(mod, "Transcribing", { keep: true });
      });
      await journey.check("transcribing-dark", "“Transcribing” reads at 14 px in the dark theme too", async () => {
        await expect(herdr).toShowInMod(mod, "Transcribing");
      });
      await journey.service("transcribed-dark", "The text is transcribed", async () => {
        earful.release("transcribed");
        await expect(herdr).toShowInTerminal(terminal, "> In the dark");
      });
      await journey.you("dictate-silent-dark", "You dictate again, saying nothing", async () => {
        await herdr.key("space", "Control_L");
        await expect(herdr).toShowInMod(mod, "recording", { keep: true });
        await herdr.key("space", "Control_L");
      });
      await journey.outcome("note-dark", "The note “Didn't hear anything” reads in the dark theme", async () => {
        await expect(herdr).toShowInMod(mod, "Didn't hear anything");
      });
    });
  });
});
