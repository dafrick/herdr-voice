// Journey J1.7 "Earful out of date" (add-voice-dictation task 7.17, reviews of #57 and #58; herdr-app-ui spec
// "Earful setup"): someone set up with an earlier release, and the copy in Earful's data folder is older than the
// one the mod's lock now pins. Dictation keeps working on it; the settings, where people who finished setup look,
// offer "Update Earful". Earful runs in test mode: the old copy is this commit's build reporting an older version
// (the fixture's `installedEarful`), the new release is served by the fixture's local server, never a real one.
import { readlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr, Journey, Release } from "../../../../scripts/journeys/journey.ts";
import { OLD_EARFUL, agentReady, alive, mod, openSettings, options, popup, servicePid, startInstalled, writeLock } from "./helpers.ts";

test.use({ journeyOptions: { ...options, earful: "installable", installedEarful: OLD_EARFUL, shared: { "herdr-voice.setup-done": true } } });

const text = "Add a test for the parser";

/** The path's script (a tone, the text), a lock that pins the test-mode build, and the old service running. */
async function prepare(herdr: Herdr, earful: Earful, { offline = false } = {}): Promise<{ release: Release; oldPid: number }> {
  const release = await earful.serveRelease();
  for (const m of release.models.filter((m) => m.id === "base" || m.vad)) earful.installModel(m);
  earful.script({ models: release.models, audio: { source: "wav", path: earful.writeTone() }, transcripts: [{ result: "text", text, delay_ms: 300 }] });
  // Offline: the download cannot be had.
  const missing = { url: `${release.base}/missing.tar.gz`, sha256: release.lock.assets["linux-x86_64"].sha256 };
  writeLock(herdr, offline ? { ...release.lock, assets: { "linux-x86_64": missing, "linux-aarch64": missing } } : release.lock);
  return { release, oldPid: startInstalled(earful, OLD_EARFUL) };
}

/** Dictates into the agent with the key: the mic records and the text lands in the agent's input. */
async function dictate(herdr: Herdr, journey: Journey, terminal: string, id: string, title: string) {
  await journey.you(`press-key-${id}`, "You press Ctrl+Space in the agent's pane and speak", async () => {
    await herdr.do("pane.focus", { terminal });
    await herdr.key("space", "Control_L");
    await expect(herdr).toShowInMod(mod, "recording", { keep: true });
  });
  await journey.you(`finish-${id}`, "You press Ctrl+Space again", () => herdr.key("space", "Control_L"));
  await journey.outcome(`inserted-${id}`, title, async () => {
    await expect(herdr).toShowInMod(mod, "inserted");
    await expect(herdr).toShowInTerminal(terminal, `> ${text}`);
    await expect(herdr).not.toShowInMod(mod, "badge:setup");
  });
}

test.describe("J1.7 Earful out of date", () => {
  test("Update from the settings", async ({ herdr, journey, earful }) => {
    const { release, oldPid } = await prepare(herdr, earful);
    const terminal = await agentReady(herdr, journey);
    await dictate(herdr, journey, terminal, "old", `Dictation works as before, on Earful ${OLD_EARFUL}: no setup, no badge`);
    await journey.you("open-settings-outdated", "You open the settings from the palette", { branch: "update" }, () => openSettings(herdr));
    await journey.check("update-offered", `The settings say Earful ${release.version} is available and offer “Update Earful”`, async () => {
      await expect(herdr).toShowInMod(popup, `Earful ${release.version} is available`);
      await expect(herdr).toShowInMod(popup, "Update Earful");
    });
    await journey.you("update", "You press U: “Update Earful”", async () => {
      await herdr.key("u");
      await expect(herdr).toShowInMod(popup, `Updated to Earful ${release.version}`);
    });
    await journey.outcome("updated", `Earful ${release.version} is installed and runs; the old service has stopped`, async () => {
      await expect(herdr).toShowInMod(popup, `Updated to Earful ${release.version}`);
      await expect(herdr).not.toShowInMod(popup, "Update Earful");
      expect(readlinkSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current"))).toBe(release.version);
      const pid = servicePid(earful);
      expect(pid).not.toBeNull();
      expect(pid).not.toBe(oldPid);
      expect(alive(oldPid)).toBe(false);
    });
  });

  test("Update fails offline", async ({ herdr, journey, earful }) => {
    const { oldPid } = await prepare(herdr, earful, { offline: true });
    const terminal = await agentReady(herdr, journey);
    await journey.you("open-settings-offline", "You open the settings from the palette", { branch: "offline" }, () => openSettings(herdr));
    await journey.check("update-offered-offline", "The settings say Earful 0.1.0 is available and offer “Update Earful”", async () => {
      await expect(herdr).toShowInMod(popup, "Earful 0.1.0 is available");
      await expect(herdr).toShowInMod(popup, "Update Earful");
    });
    await journey.you("update-offline", "You press U: “Update Earful”, but you are offline", async () => {
      await herdr.key("u");
      await expect(herdr).toShowInMod(popup, "Retry");
    });
    await journey.outcome("update-failed", `The download fails; the settings say dictation keeps using Earful ${OLD_EARFUL}, with Retry`, async () => {
      await expect(herdr).toShowInMod(popup, `Couldn't update Earful: The download failed. Dictation keeps using Earful ${OLD_EARFUL}.`);
      await expect(herdr).toShowInMod(popup, "Retry");
      expect(readlinkSync(join(earful.env().XDG_DATA_HOME!, "earful/bin/current"))).toBe(OLD_EARFUL);
      expect(servicePid(earful)).toBe(oldPid);
    });
    await journey.you("close-settings-offline", "You press Esc", async () => {
      await herdr.key("Escape");
      await expect(herdr).not.toShowOverlay(mod);
    });
    await dictate(herdr, journey, terminal, "offline", `Dictation still works, on Earful ${OLD_EARFUL}`);
  });
});
