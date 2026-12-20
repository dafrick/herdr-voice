// Stress paths, not user journeys (#47), so they live outside tests/journeys and no journey run takes them: the
// popup's microphone list with live levels while you press Copy again and again, and a dictation with live levels.
// On a busy machine herdr-app drops the mod's connection now and then (its WebSocket closes once the mod is 8
// messages behind), and the mod must get over it without showing anything. `just journey-stress-run` runs them
// (scripts/stress.ts, with playwright.config.ts here), with herdr-app starved of CPU (HERDR_VOICE_STRESS_STARVE)
// for HERDR_VOICE_STRESS seconds each.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { expect, test } from "../../../../scripts/journeys/journey.ts";
import type { Earful, Herdr } from "../../../../scripts/journeys/journey.ts";
import { agentReady, floatBounds, mod, options, popup } from "../journeys/helpers.ts";

test.use({ journeyOptions: options });

const seconds = Number(process.env.HERDR_VOICE_STRESS ?? 0);

/**
 * With HERDR_VOICE_STRESS_STARVE=<workers>, herdr-app shares one CPU with that many stress-ng workers while the path
 * runs: a busy machine for herdr-app alone, so the rest of the machine stays usable.
 */
const starve = Number(process.env.HERDR_VOICE_STRESS_STARVE ?? 0);

/** Runs `body` with herdr-app starved of CPU, when asked to (`starve`). */
async function starved<T>(herdr: Herdr, body: () => Promise<T>): Promise<T> {
  if (!(starve > 0)) return body();
  const pid = readFileSync(join(herdr.root, "pid"), "utf8").trim();
  const cpu = String(availableParallelism() - 1);
  // Every thread of the window, on the last CPU, with the workers.
  spawnSync("taskset", ["-a", "-p", "-c", cpu, pid], { stdio: "ignore" });
  const workers = spawn("stress-ng", ["--cpu", String(starve), "--taskset", cpu, "--quiet"], { stdio: "ignore" });
  try {
    return await body();
  } finally {
    workers.kill("SIGINT");
    await new Promise((r) => workers.once("close", r));
  }
}

/** The mod's connections in Earful's protocol log that made the request `method`: `config.get` for the popup's. */
function connectionsThatCalled(log: string | null, method: string): number {
  const ids = new Set<number>();
  for (const line of (log ?? "").split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as { connection: number; client: string; request?: string };
    if (entry.client === mod && entry.request === method) ids.add(entry.connection);
  }
  return ids.size;
}

/** How each connection ended, from Earful's log and the mod's, for the stress runner's output. */
function endings(herdr: Herdr, earful: Earful): void {
  for (const line of earful.diagnostics().split("\n")) if (line.includes(" ended: ")) console.log(`stress: ${line.trim()}`);
  const lines = herdr.diagnostics(400).split("\n");
  for (const line of lines) if (line.includes("herdr-voice: ") && !line.includes("hello answered")) console.log(`stress: ${line.trim()}`);
  // The time from the open socket to hello's reply, for each connection the mod made (#71 review).
  const ms = lines.flatMap((l) => [...l.matchAll(/hello answered in (\d+) ms \(attempt (\d+)\)/g)]).map((m) => Number(m[1]));
  const retried = lines.filter((l) => /hello answered in \d+ ms \(attempt [2-9]\)/.test(l)).length;
  if (ms.length) {
    ms.sort((a, b) => a - b);
    console.log(`stress: hello answered in ${ms[0]}–${ms[ms.length - 1]} ms (median ${ms[Math.floor(ms.length / 2)]}) over ${ms.length} connections, ${retried} after a retry`);
  }
}

/** What the popup shows that it must not while you use it: an error, or the microphone list gone. */
function problems(shown: string[]): string[] {
  const out = shown.filter((w) => /^Couldn't|no longer valid|connection|Not connected|^Listen again$/.test(w));
  if (!shown.includes("System default (Built-in Microphone)")) out.push("(the microphone list closed)");
  return out;
}

/** Samples what the popup shows every 50 ms until `stop()`: the `problems`, and how often it said "Connecting". */
function watch(herdr: Herdr) {
  const seen = new Set<string>();
  let connecting = 0;
  let was = false;
  const timer = setInterval(() => {
    const shown = (herdr.shared(`journey.shown.${popup}`) as { shown?: string[] } | undefined)?.shown ?? [];
    for (const p of problems(shown)) seen.add(p);
    const now = shown.includes("Connecting to Earful…");
    if (now && !was) connecting++;
    was = now;
  }, 50);
  return { stop: () => (clearInterval(timer), { problems: [...seen], connecting }) };
}

test.describe("Stress: the microphone list under load", () => {
  test.skip(!(seconds > 0), "runs only when asked for: HERDR_VOICE_STRESS=<seconds> (just journey-stress-run)");
  test.setTimeout((seconds + 180) * 1000);

  test("Live levels while you copy", async ({ herdr, journey, earful }) => {
    await earful.start({
      devices: [
        { name: "Built-in Microphone", default: true, level: 0.4 },
        { name: "USB Headset", level: 0.6 },
      ],
      transcripts: [{ result: "text", text: "Copy me", delay_ms: 300 }],
      clipboard: { to: "file", path: "clipboard.txt" },
    });
    const terminal = await agentReady(herdr, journey);
    await journey.you("dictate", "You dictate “Copy me”", async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "recording", { keep: true });
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInTerminal(terminal, "> Copy me");
    });
    await journey.you("right-click-mic", "You right-click the mic: the microphone list with live levels", async () => {
      const [x, y, w, h] = await floatBounds(herdr);
      await herdr.click(Math.round(x + w / 2), Math.round(y + h / 2), 3);
      await expect(herdr).toShowInMod(popup, "levels:live");
    });
    let copies = 0;
    let seen = { problems: [] as string[], connecting: 0 };
    await journey.you("copy-while-live", `You press C again and again for ${seconds} s while the levels move`, async () => {
      const watcher = watch(herdr);
      try {
        await starved(herdr, async () => {
          const end = Date.now() + seconds * 1000;
          while (Date.now() < end) {
            await herdr.key("c");
            await expect(herdr).toShowInMod(popup, "Copied ✓ · clears in 5 min", { keep: true });
            copies++;
            // Let the held "Copied ✓" go, so the next press shows it anew.
            await herdr.do(`${mod}.journey-release`);
            await expect(herdr).toShowInMod(popup, "Copy");
          }
        });
      } finally {
        seen = watcher.stop();
      }
    });
    await journey.outcome("nothing-shown", "Every copy worked, the levels still move, and the popup never showed a problem", async () => {
      const connections = connectionsThatCalled(earful.protocolLog(), "config.get");
      // The numbers `just journey-stress-run` adds up, and how each connection ended, from both sides.
      console.log(
        `stress: ${copies} copies, ${connections - 1} dropped connections, problems shown: ${JSON.stringify(seen.problems)}, "Connecting to Earful…" shown ${seen.connecting} times`,
      );
      endings(herdr, earful);
      await expect(herdr).toShowInMod(popup, "levels:live");
      expect(seen.problems).toEqual([]);
    });
  });

  test("Levels while you dictate", async ({ herdr, journey, earful }) => {
    await earful.start({
      audio: { source: "wav", path: earful.writeTone(120), device: "Built-in Microphone" },
      transcripts: [{ result: "text", text: "Still here", delay_ms: 300 }],
    });
    const terminal = await agentReady(herdr, journey);
    const lost: string[] = [];
    await journey.you("dictate-long", `You dictate for ${seconds} s while the meter moves`, async () => {
      await herdr.key("space", "Control_L");
      await expect(herdr).toShowInMod(mod, "recording", { keep: true });
      await starved(herdr, async () => {
        const end = Date.now() + seconds * 1000;
        while (Date.now() < end) {
          const shown = (herdr.shared(`journey.shown.${mod}`) as { shown?: string[] } | undefined)?.shown ?? [];
          for (const w of shown) if (/lost|Couldn't|stopped/i.test(w) && !lost.includes(w)) lost.push(w);
          await new Promise((r) => setTimeout(r, 50));
        }
      });
      await herdr.key("space", "Control_L");
    });
    await journey.outcome("inserted-long", "The text is in the agent's input, and the mic never said the dictation was lost", async () => {
      // The mic's connections: the ones that started a dictation or asked for its state.
      const connections = connectionsThatCalled(earful.protocolLog(), "dictation.status");
      console.log(`stress: 1 dictations, ${Math.max(0, connections - 1)} dropped connections, problems shown: ${JSON.stringify(lost)}`);
      endings(herdr, earful);
      await expect(herdr).toShowInTerminal(terminal, "> Still here");
      expect(lost).toEqual([]);
    });
  });
});
