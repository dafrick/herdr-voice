// Uninstall, copy names and the palette (add-uninstall; herdr-app-ui spec "Uninstall from the palette", "Layout copies
// with names that never fail", "Palette entries name setup"). Setup runs on herdr's own "Herdr", as for anyone who
// just installed the mod, then "Voice: uninstall" removes it: Herdr's home is as it was before setup, but for herdr's
// own bookkeeping, and Earful's folders stay or go as the person said. Then a reinstall over what deleting the mod by
// hand used to leave, and the palette before setup.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test, waitMs } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr, Journey, Release } from "../../../../scripts/journeys/journey.ts";
import { expectNoDialog, mod, openSetup, palette, popup, serviceRunning, writeLock } from "./helpers.ts";

/** What the uninstall dialog shows, for `toShowInMod`. */
const dialog = "herdr-voice/uninstall";
const question = "Also delete Earful, its speech models and its log?";

/** Files herdr writes for itself as it runs (its guide calls them bookkeeping), and the journey's own toast mod. */
const bookkeeping = /^(shared\.json|view\.json|window\.json|windows\.json|seen\.json|installed\.json|update-notes\.json|data\/|frame\/|icons\/|themes\/|update-notes-media\/|mods\/(?!herdr-voice\/)|AGENTS\.md|[^/]*\.d\.ts|herdr-app\.sock)/;

/** Every file in Herdr's home but herdr's bookkeeping, with a hash of its content. */
function snapshot(herdr: Herdr): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const rel = relative(herdr.home, path);
      if (bookkeeping.test(rel)) continue;
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (st.isFile()) out[rel] = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);
    }
  };
  walk(herdr.home);
  return out;
}

/** The files that differ between two snapshots: added, removed or changed. */
function changed(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]).sort();
}

/** The release setup installs Earful from, its models not yet installed, and a practice that is heard. */
async function prepare(herdr: Herdr, earful: Earful): Promise<Release> {
  const release = await earful.serveRelease();
  earful.script({ models: release.models, audio: { source: "wav" as const, path: earful.writeTone() }, transcripts: [{ result: "text", text: "Hello there.", delay_ms: 300 }] });
  writeLock(herdr, release.lock);
  return release;
}

/** Earful on PATH, with the model installed, as a person who keeps Earful has it. */
async function preparePath(earful: Earful): Promise<void> {
  const release = await earful.serveRelease({ tarball: false });
  earful.script({ models: release.models, audio: { source: "wav" as const, path: earful.writeTone() }, transcripts: [{ result: "text", text: "Hello there.", delay_ms: 300 }] });
  for (const m of release.models.filter((m) => m.id === "base" || m.vad)) earful.installModel(m);
}

/** Setup on "Herdr", start to end: install Earful, download base, Ctrl+Space, the mic in a copy, practice skipped. */
async function setUp(herdr: Herdr, journey: Journey, id: string): Promise<void> {
  await openSetup(herdr, journey, `choose-setup-${id}`, undefined, `open-palette-${id}`);
  await journey.you(`setup-all-${id}`, "You press Enter for Install, the model and the key, Enter for the copy with the mic, S to skip the practice, and Enter: Done", async () => {
    await expect(herdr).toShowInMod(popup, "step:earful");
    await herdr.key("Return");
    await expect(herdr).toShowInMod(popup, "step:model");
    await herdr.key("Return");
    await expect(herdr).toShowInMod(popup, "step:key");
    await herdr.key("Return");
    await expect(herdr).toShowInMod(popup, "step:mic");
    await herdr.key("Return");
    await expect(herdr).toShowLayout("main-herdr-voice");
    await expect(herdr).toShowInMod(popup, "step:practice");
    await herdr.key("s");
    await expect(herdr).toShowInMod(popup, "step:done");
    await herdr.key("Return");
    await expectNoDialog(herdr);
  });
  await journey.check(`set-up-${id}`, "herdr shows the copy “Herdr + mic” with the mic; Ctrl+Space is bound", async () => {
    await expect(herdr).toShowLayout("main-herdr-voice");
    await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
    expect(readFileSync(join(herdr.home, "keys.json"), "utf8")).toContain('"herdr-voice.toggle"');
  });
}

/** "Voice: uninstall" from the palette, the answer to the question, and the report. */
async function uninstall(herdr: Herdr, journey: Journey, id: string, deleteData: boolean, data: string): Promise<void> {
  await journey.you(`palette-uninstall-${id}`, "You open the palette and choose “Voice: uninstall”", async () => {
    await palette(herdr, "Voice: uninstall");
    await expect(herdr).toShowOverlay(mod);
  });
  await journey.check(`uninstall-asks-${id}`, "It says what it removes and asks once: “Also delete Earful, its speech models and its log?” (No by default)", async () => {
    await expect(herdr).toShowInMod(dialog, question);
    await expect(herdr).toShowInMod(dialog, "on:No, keep them");
    await expect(herdr).toShowInMod(dialog, "The layout copies setup made, and their options in settings.json");
  });
  if (deleteData) {
    await journey.you(`answer-yes-${id}`, "You press Y: “Yes, delete them”", async () => {
      await herdr.key("y");
      await expect(herdr).toShowInMod(dialog, "on:Yes, delete them");
    });
  }
  await journey.you(`confirm-uninstall-${id}`, "You press Enter: “Uninstall”", async () => {
    await herdr.key("Return");
    await expect(herdr).toShowInMod(dialog, "herdr-voice is uninstalled");
  });
  await journey.check(`uninstall-report-${id}`, "It says what it removed and what it left; herdr shows “Herdr” again", async () => {
    await expect(herdr).toShowLayout("main");
    await expect(herdr).toShowInMod(dialog, "removed:Layout “Herdr + mic” (layouts/main-herdr-voice.json)");
    await expect(herdr).toShowInMod(dialog, "removed:The toggle key, Ctrl+Space, in keys.json");
    if (deleteData) await expect(herdr).toShowInMod(dialog, `removed:Earful and its speech models (${data})`);
    else await expect(herdr).toShowInMod(dialog, `kept:Earful and its speech models (${data}), so a reinstall is quick`);
  });
  await journey.you(`close-report-${id}`, "You press Enter: “Close”", async () => {
    await herdr.key("Return");
    await expectNoDialog(herdr);
  });
  await journey.outcome(`uninstalled-${id}`, "herdr-voice is gone, and a notification says so; herdr reports no error", async () => {
    // On "Herdr" herdr's own toast draws it, which the journeys cannot read (journey-toast is the journey layout's).
    await expect(herdr).toShowOverlay("toast");
    await herdr.waitFor(() => !existsSync(join(herdr.home, "mods", mod)), waitMs, "the mod's folder to be deleted");
    await expect(herdr).toReportNoErrors();
  });
}

test.describe("Uninstall", () => {
  test.use({ journeyOptions: { earful: "installable", mergeKeys: false } });

  for (const deleteData of [false, true]) {
    const id = deleteData ? "all" : "keep";
    test(deleteData ? "Uninstall, deleting Earful and its models" : "Uninstall, keeping Earful and its models", async ({ herdr, journey, earful }) => {
      await prepare(herdr, earful);
      let before: Record<string, string> = {};
      await journey.note(`start-uninstall-${id}`, "herdr shows its own “Herdr”; herdr-voice is installed but not set up; there is no Earful", async () => {
        await herdr.do("layout.switch", { name: "main" });
        await expect(herdr).toShowLayout("main");
        before = snapshot(herdr);
      });
      await setUp(herdr, journey, id);
      await uninstall(herdr, journey, id, deleteData, join(earful.env().XDG_DATA_HOME!, "earful"));
      await journey.check(`nothing-left-${id}`, deleteData ? "Herdr's home is as before setup, without herdr-voice; Earful's folders are gone" : "Herdr's home is as before setup, without herdr-voice; Earful and its models stay", async () => {
        const data = join(earful.env().XDG_DATA_HOME!, "earful");
        const config = join(earful.env().XDG_CONFIG_HOME!, "earful");
        await expect(herdr).toShowLayout("main");
        expect(changed(before, snapshot(herdr))).toEqual(Object.keys(before).filter((f) => f.startsWith("mods/herdr-voice/")).sort());
        for (const key of ["herdr-voice.setup-done", "herdr-voice.installed", "herdr-voice.uninstalling"]) expect(herdr.shared(key) ?? null).toBeNull();
        expect(serviceRunning(earful)).toBe(false);
        expect(existsSync(data)).toBe(!deleteData);
        if (!deleteData) expect(existsSync(join(data, "bin", "current", "earful"))).toBe(true);
        if (deleteData) expect(existsSync(config)).toBe(false);
      });
    });
  }
});

test.describe("Reinstall over what deleting by hand left", () => {
  test.use({ journeyOptions: { earful: true } });

  test("Stale layout options in settings.json", async ({ herdr, journey, earful }) => {
    await preparePath(earful);
    await journey.note("start-stale-options", "herdr-voice was deleted by hand: settings.json still holds options of its old copies (main-mic, main-herdr-voice)", async () => {
      const file = join(herdr.home, "settings.json");
      const settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      writeFileSync(file, `${JSON.stringify({ ...settings, layouts: { "main-mic": { pane_gaps: "8" }, "main-herdr-voice": { pane_gaps: "8" } } }, null, 2)}\n`);
      await herdr.do("layout.switch", { name: "main" });
      await expect(herdr).toShowLayout("main");
    });
    await openSetup(herdr, journey, "choose-setup-stale-options", undefined, "open-palette-stale-options");
    await journey.check("mic-step-stale-options", "Setup is at the mic step", () => expect(herdr).toShowInMod(popup, "step:mic"));
    await journey.you("add-mic-stale-options", "You press Enter: “Make my copy with the mic”", () => herdr.key("Return"));
    await journey.outcome("copy-stale-options", "The mic is in a copy under a free name, “main-herdr-voice-2”; no error", async () => {
      await expect(herdr).toShowLayout("main-herdr-voice-2");
      await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
      await expect(herdr).toReportNoErrors();
      await expect(herdr).not.toShowInMod(popup, "Couldn't change the layout");
    });
  });
});

test.describe("The palette before setup", () => {
  test.use({ journeyOptions: { earful: true, mergeKeys: false } });

  test("Voice: setup, then Voice: settings", async ({ herdr, journey, earful }) => {
    await preparePath(earful);
    await journey.note("start-palette", "herdr-voice is installed but not set up", () => {});
    await journey.you("type-voice", "You open the palette and type “Voice”", async () => {
      await herdr.key("p", "Control_L", "Shift_L");
      await herdr.type("Voice");
      await expect.poll(async () => (await herdr.status()).overlays.length).toBeGreaterThan(0);
    });
    // herdr's status does not say what the palette lists: the entries herdr reads from the installed mod are checked,
    // and the picture shows them listed.
    await journey.check("palette-entries", "The palette lists the mod's entries: “Voice: setup” first, “Voice: start/stop dictation”, “Voice: uninstall” and the others", async () => {
      const installed = JSON.parse(readFileSync(join(herdr.home, "mods", mod, "mod.json"), "utf8")) as { palette: { title: string; command: string }[] };
      expect(installed.palette.map((e) => e.title)).toEqual(["Voice: setup", "Voice: start/stop dictation", "Voice: cancel", "Voice: settings", "Voice: press the message's button", "Voice: no mic spot in this layout", "Voice: uninstall"]);
      expect(installed.palette.find((e) => e.title === "Voice: start/stop dictation")?.command).toBe("herdr-voice.toggle");
      await expect(herdr).toReportNoErrors();
    });
    await journey.you("choose-voice-setup", "You choose “Voice: setup”: setup opens", async () => {
      await herdr.key("Escape");
      await palette(herdr, "Voice: setup");
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "step:key");
      await expect(herdr).toReportNoErrors();
    });
    await journey.you("close-setup-palette", "You press Esc: setup closes before it has ended", async () => {
      await herdr.key("Escape");
      await expectNoDialog(herdr);
    });
    await journey.you("choose-voice-settings", "You open the palette and choose “Voice: settings”", () => palette(herdr, "Voice: settings"));
    await journey.outcome("settings-opens-setup", "Setup opens, not herdr's error, as setup has not ended", async () => {
      await expect(herdr).toShowOverlay(mod);
      await expect(herdr).toShowInMod(popup, "step:key");
      await expect(herdr).toReportNoErrors();
    });
  });
});
