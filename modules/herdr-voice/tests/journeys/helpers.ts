// Shared setup of the herdr-voice journeys: the mic floating where design 11 puts it (bottom right of the terminal
// area; placing it is task 7.7's "Add the mic", so the journeys put it there themselves), Earful's test mode on
// PATH, and a space with the fake agent.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, waitMs } from "../../../../scripts/journeys/journey.ts";
import { earfulBinDir, scriptPath } from "../../../../scripts/journeys/lib/earful.ts";
import type { Earful, Herdr, Journey, JourneyOptions } from "../../../../scripts/journeys/journey.ts";

export const mod = "herdr-voice";
/** What the popup (and setup in it) shows, for `toShowInMod`. */
export const popup = "herdr-voice/popup";

/** The journey options of every herdr-voice journey. */
export const options: JourneyOptions = {
  earful: true,
  floating: { main: [{ id: "herdr-voice-mic", content: { mod, props: { journey: true } }, edge: "bottom", align: "end" }] },
};

const agent = join(import.meta.dirname, "fake-agent.mjs");

/** Where a floating block is, in window pixels: `[x, y, width, height]` from `herdr-app status`. */
export async function floatBounds(herdr: Herdr, id = "herdr-voice-mic"): Promise<[number, number, number, number]> {
  const floats = (await herdr.status()).floats as Record<string, { bounds: [number, number, number, number] }> | undefined;
  const b = floats?.[id]?.bounds;
  if (!b) throw new Error(`no floating block ${id}; floats: ${JSON.stringify(floats)}`);
  return b;
}

/**
 * Clicks a part of the mic: its middle (the minimal mic), its left end (× while recording), its right end (■ while
 * recording, or a note's action). Waits until the control has its new width, since it animates, and moves the
 * pointer away afterwards, to `away` (window pixels).
 */
export async function clickMic(herdr: Herdr, part: "middle" | "left" | "right" = "middle", away: [number, number] = rest): Promise<void> {
  let bounds = await floatBounds(herdr);
  await herdr.waitFor(async () => {
    const next = await floatBounds(herdr);
    const same = next.every((v, i) => v === bounds[i]);
    bounds = next;
    return same;
  }, waitMs, "the mic to stop resizing");
  const [x, y, w, h] = bounds;
  const at = herdr.windowPoint({ middle: x + w / 2, left: x + 18, right: x + w - 24 }[part], y + h / 2);
  await herdr.click(...at);
  // Move the pointer off the mic, so the control as it grows is not drawn hovered (screenshots of shared steps
  // must match the key's path).
  await herdr.sandbox(["move", ...at.map(String), ...away.map(String)]);
}

/** Where the pointer rests between clicks, in window pixels: away from the mic and from herdr's controls. */
export const rest: [number, number] = [700, 450];

/**
 * Clicks the × that appears while the pointer is on the small control (Starting, Transcribing): moves the pointer
 * onto the mic, waits until it has grown to show ×, clicks ×, and moves the pointer away.
 */
export async function clickHoverCancel(herdr: Herdr): Promise<void> {
  const [x, y, w, h] = await floatBounds(herdr);
  const [mx, cy] = herdr.windowPoint(x + w / 2, y + h / 2);
  await herdr.sandbox(["move", ...rest.map(String), String(mx), String(cy)]);
  let bounds = await floatBounds(herdr);
  await herdr.waitFor(async () => {
    const next = await floatBounds(herdr);
    const settled = next[2] > w && next.every((v, i) => v === bounds[i]);
    bounds = next;
    return settled;
  }, waitMs, "× to appear on the mic");
  const [nx, , nw] = bounds;
  const [at] = herdr.windowPoint(nx + nw - 19, 0);
  await herdr.click(at, cy);
  await herdr.sandbox(["move", String(at), String(cy), ...rest.map(String)]);
}

/**
 * Opens a space "demo" with the fake agent and waits until it shows its input line. `paste: false` starts it
 * without bracketed paste; `look: "demo"` draws it as the README demo shows it, `"blank"` draws nothing;
 * `promptRow` draws only `› ` and the input on that row (the gallery card). Returns the terminal's address.
 */
export async function openAgent(herdr: Herdr, { paste = true, title = "", place = "", look = "", promptRow = 0 } = {}): Promise<string> {
  const argv = ["node", agent, ...(paste ? [] : ["--no-paste"]), ...(title ? ["--title", title] : []), ...(look === "demo" ? ["--demo"] : look === "blank" ? ["--blank"] : []), ...(promptRow ? ["--prompt", String(promptRow)] : [])];
  // `place`: beside the focused pane in the same tab; otherwise in a new space "demo".
  const opened = (await (place ? herdr.do("terminal.open", { argv, place }) : herdr.do("space.new", { name: "demo", argv }))) as { terminal: string };
  const terminal = opened.terminal;
  const ready = look === "demo" ? "Enter to send" : promptRow ? "›" : "\n>";
  // A blank agent shows nothing to wait for; the screenshot after it waits for a still window.
  if (look !== "blank") await herdr.waitFor(async () => (await herdr.terminalText(terminal)).includes(ready), waitMs, "the agent's input line");
  return terminal;
}

/** The first steps of every path that dictates into the agent: herdr with the mic, the agent focused. */
export async function agentReady(herdr: Herdr, journey: Journey, { paste = true } = {}): Promise<string> {
  let terminal = "";
  const suffix = paste ? "" : "-no-paste";
  await journey.note(`start${suffix}`, `An agent${paste ? "" : " without bracketed paste"} runs; the mic sits at the bottom right`, async () => {
    terminal = await openAgent(herdr, { paste });
  });
  await journey.check(`idle${suffix}`, "The mic is idle and the agent's input is empty", async () => {
    await expect(herdr).toShowInMod(mod, "mic");
    await expect(herdr).toShowInTerminal(terminal, "bracketed paste");
    await expect(herdr).toReportNoErrors();
  });
  return terminal;
}

/** Puts a lock file into the sandbox's copy of the mod, naming a release the journey serves (never a real one). */
export function writeLock(herdr: Herdr, lock: unknown): void {
  writeFileSync(join(herdr.home, "mods", mod, "earful.lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
}

/**
 * Opens setup from the palette, as a person does: two steps, typing (the palette shows) and choosing "Voice: setup",
 * which always opens setup. `choose` is the id of the second step, whose screenshot is the setup dialog; `palette`
 * the first's, which differs when the mic is on screen.
 */
export async function openSetup(herdr: Herdr, journey: Journey, choose: string, branch?: string, palette = "open-palette"): Promise<void> {
  await journey.you(palette, "You open the palette and type “Voice: setup”", branch ? { branch } : {}, async () => {
    await herdr.key("p", "Control_L", "Shift_L");
    await herdr.type("Voice: setup");
  });
  await journey.you(choose, "You choose “Voice: setup”: setup opens", async () => {
    await herdr.key("Return");
    await expect(herdr).toShowOverlay(mod);
    // Never herdr's "unknown command" (rc.1 UX trial): no copy of the mod runs before setup.
    await expect(herdr).toReportNoErrors();
  });
}

/**
 * The mod's dialog or popup is closed. Until setup has ended the mod keeps an empty window that answers its commands
 * (main.js Listener), an overlay of the mod too: while it runs (it says so in journeys), one overlay of the mod is
 * that window, else none.
 */
export async function expectNoDialog(herdr: Herdr): Promise<void> {
  const listening = () => ((herdr.shared("journey.shown.herdr-voice/listener") as { shown?: string[] } | undefined)?.shown ?? []).includes("listening");
  await herdr.waitFor(async () => (await herdr.status()).overlays.filter((o) => o === mod).length === (listening() ? 1 : 0), waitMs, "the mod's dialog to close");
  if (listening()) await expect(herdr).toShowOverlay(mod);
  else await expect(herdr).not.toShowOverlay(mod);
}

/** Stops the Earful service, whoever started it, as its idle exit or `pkill earful` would. */
export function stopService(earful: Earful): void {
  spawnSync(join(earfulBinDir(), "earful"), ["service", "stop", "--now"], { env: earful.env(), timeout: waitMs });
}

/** Whether an Earful service runs (its connection file is there). */
export function serviceRunning(earful: Earful): boolean {
  return existsSync(join(earful.env().XDG_RUNTIME_DIR!, "earful", "connection.json"));
}

/** The pid in Earful's connection file, or null; a service killed outright leaves its file behind. */
export function servicePid(earful: Earful): number | null {
  try {
    return (JSON.parse(readFileSync(join(earful.env().XDG_RUNTIME_DIR!, "earful", "connection.json"), "utf8")) as { pid?: number }).pid ?? null;
  } catch {
    return null;
  }
}

/**
 * Breaks the path's test script, so a service started from now on fails to start; returns a function that mends
 * it. `earful version` still answers, so the mod still finds Earful.
 */
export function breakScript(herdr: Herdr): () => void {
  const file = scriptPath(herdr.root);
  const good = readFileSync(file, "utf8");
  writeFileSync(file, "not a test script\n");
  return () => writeFileSync(file, good);
}

/**
 * The Earful the out-of-date paths start with in Earful's data folder (`installedEarful`): older than the
 * test-mode build's 0.1.0 by its pre-release part alone, with a protocol that fits.
 */
export const OLD_EARFUL = "0.1.0-rc.1";

/**
 * Starts the service from the Earful in the data folder (`installedEarful`), as an earlier dictation would have,
 * with the path's script (write that first); returns its pid.
 */
export function startInstalled(earful: Earful, version: string): number {
  earful.scriptInstalled(version);
  const bin = join(earful.env().XDG_DATA_HOME!, "earful", "bin", version, "earful");
  const r = spawnSync(bin, ["service", "connect", "--json"], { env: earful.env(), encoding: "utf8", timeout: waitMs });
  if (r.status !== 0) throw new Error(`the installed Earful did not start: ${r.stderr || r.stdout}`);
  const pid = servicePid(earful);
  if (!pid) throw new Error("the installed Earful's connection file has no pid");
  return pid;
}

/**
 * Waits until a new service serves in place of `oldPid`'s, which has exited: the connection file names another
 * process (the stop and the new start each take a moment, so it is polled, never read once).
 */
export async function newService(herdr: Herdr, earful: Earful, oldPid: number): Promise<void> {
  await herdr.waitFor(() => {
    const pid = servicePid(earful);
    return pid !== null && pid !== oldPid && alive(pid) && !alive(oldPid);
  }, waitMs, "the new Earful service in place of the old one");
}

/** Whether a process runs. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens the popup as the palette's "Voice: settings" does (`herdr-voice.popup`), at the last result and settings,
 * once setup has ended. Not with a right-click: that opens the microphone list, whose live levels a loaded machine
 * may not read fast enough, and Earful then drops the popup's connection.
 */
export async function openSettings(herdr: Herdr): Promise<void> {
  await herdr.do(`${mod}.popup`);
  await expect(herdr).toShowOverlay(mod);
  await expect(herdr).toShowInMod(popup, "Toggle key: Ctrl+Space", { keep: true });
  // The popup takes the keyboard once it is drawn (it focuses itself again after 300 ms).
  await new Promise((r) => setTimeout(r, 500));
}

/**
 * The mic's slot, in a layout without the mic, shows `text` at the mic's spot: the copy says it draws it, and the
 * floating block has a size (design 24). Words alone are not enough: a copy that draws nothing still knows what it
 * would show (the rc.2 hardware trial).
 */
export async function expectSlot(herdr: Herdr, text: string, options: { keep?: boolean } = {}): Promise<void> {
  await expect(herdr).toShowInMod(mod, text, options);
  await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: false });
}

/** The slot draws nothing: at rest without the mic. */
export async function expectEmptySlot(herdr: Herdr): Promise<void> {
  await expect(herdr).toShowInMod(mod, "nothing");
  await expect(herdr).toShowFloat("herdr-voice-mic", { hidden: true });
}

/** Runs the palette entry whose title starts with `title`. */
export async function palette(herdr: Herdr, title: string): Promise<void> {
  await herdr.key("p", "Control_L", "Shift_L");
  await herdr.type(title);
  await herdr.key("Return");
}

/** Presses the button of the message the mic shows, by key: the palette's "Voice: press the message's button". */
export async function pressMessageButton(herdr: Herdr): Promise<void> {
  await palette(herdr, "Voice: press");
}

/** A value every mod can read (herdr's `shared.json`, which herdr writes a moment after a change). */
export function sharedValue(herdr: Herdr, key: string): unknown {
  try {
    return (JSON.parse(readFileSync(join(herdr.home, "shared.json"), "utf8")) as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * Dictates with the key where the mic is not drawn, and checks that every state shows at the mic's spot: Starting,
 * recording, Transcribing, the check mark, then nothing again (spec "Control without the mic"). Earful's script must
 * hold the microphone with `open_until: "mic-open"` and the text with `until: "transcribed"`. `id` makes the step
 * ids of the path its own.
 */
export async function dictateInSlot(herdr: Herdr, journey: Journey, earful: Earful, terminal: string, text: string, id: string): Promise<void> {
  await journey.you(`press-key-${id}`, "You press Ctrl+Space in the agent's pane", async () => {
    await herdr.do("pane.focus", { terminal });
    await herdr.key("space", "Control_L");
  });
  await journey.check(`starting-${id}`, "“Starting” shows where the mic would be", () => expectSlot(herdr, "Starting"));
  await journey.service(`recording-${id}`, "The microphone opens: the control records, with its level meter", async () => {
    earful.release("mic-open");
    await expectSlot(herdr, "recording");
  });
  await journey.you(`finish-${id}`, "You speak, then press Ctrl+Space again", () => herdr.key("space", "Control_L"));
  await journey.check(`transcribing-${id}`, "“Transcribing” shows in the same spot", () => expectSlot(herdr, "Transcribing"));
  await journey.outcome(`inserted-${id}`, "The text is in the agent's input and the check mark shows", async () => {
    earful.release("transcribed");
    await expectSlot(herdr, "inserted");
    await expect(herdr).toShowInTerminal(terminal, `> ${text}`);
  });
  await journey.check(`empty-${id}`, "Then the spot is empty again", () => expectEmptySlot(herdr));
}
