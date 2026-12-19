// Reproduces #47 on purpose: runs the stress paths (tests/stress/popup.stress.ts: the popup's microphone list,
// and a long dictation) again and again, each run under stress-ng, and counts the runs in which a connection of the
// mod dropped and those in which the mod showed a problem. Not part of `just check`; `just journey-stress-run` runs it.
//
//   node modules/herdr-voice/scripts/stress.ts <runs> <seconds>   each path goes on for <seconds>
//
// herdr-app is pinned to one CPU and shares it with 12 stress-ng workers (HERDR_VOICE_STRESS_STARVE), so it gets
// about a thirteenth of a CPU while the rest of the machine stays usable. Other work on the machine adds to that, so
// the load average before and after each run is printed with it.
import { spawn, spawnSync } from "node:child_process";
import { loadavg } from "node:os";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");

/** One run of every stress path: the actions done (copies, dictations), the connections dropped, problems shown. */
export interface Run {
  passed: boolean;
  actions: number;
  drops: number;
  problems: string[];
}

/** Reads a run's output: each stress path prints a `stress:` summary line; a path that failed early prints none. */
export function parseRun(output: string, passed: boolean, paths = 2): Run {
  const run: Run = { passed, actions: 0, drops: 0, problems: [] };
  let found = 0;
  for (const m of output.matchAll(/stress: (\d+) (?:copies|dictations), (\d+) dropped connections, problems shown: (\[.*?\])/g)) {
    found++;
    run.actions += Number(m[1]);
    run.drops += Number(m[2]);
    run.problems.push(...(JSON.parse(m[3]) as string[]));
  }
  if (found < paths && !passed) run.problems.push("(a path failed before its summary)");
  return run;
}

/** The totals over all runs, in words. */
export function summary(runs: Run[]): string {
  const n = runs.length;
  const dropped = runs.filter((r) => r.drops > 0).length;
  const drops = runs.reduce((sum, r) => sum + r.drops, 0);
  const shown = runs.filter((r) => r.problems.length > 0).length;
  const failed = runs.filter((r) => !r.passed).length;
  return `stress: the connection dropped in ${dropped} of ${n} runs (${drops} drops); the popup showed a problem in ${shown} of ${n}; ${failed} of ${n} failed`;
}

function load(): string {
  return loadavg()
    .map((l) => l.toFixed(1))
    .join(" ");
}

async function main(args: string[]): Promise<number> {
  const runs = Number(args[0] ?? 5);
  const seconds = Number(args[1] ?? 40);
  if (!(runs > 0) || !(seconds > 0) || seconds > 50) {
    // A device test ends after 60 s, and the path must end before it.
    console.error("usage: stress.ts <runs> <seconds, at most 50>");
    return 2;
  }
  if (spawnSync("stress-ng", ["--version"]).status !== 0) {
    console.error("stress.ts: stress-ng is not on PATH; run it in the dev shell (`just journey-stress-run`)");
    return 2;
  }
  const results: Run[] = [];
  for (let i = 1; i <= runs; i++) {
    const before = load();
    const output: string[] = [];
    const code = await new Promise<number>((done) => {
      const run = spawn("pnpm", ["exec", "playwright", "test", "-c", "modules/herdr-voice/tests/stress/playwright.config.ts"], {
        cwd: root,
        env: { HERDR_VOICE_STRESS_STARVE: "12", ...process.env, HERDR_VOICE_STRESS: String(seconds), PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const s of [run.stdout, run.stderr]) s.on("data", (d) => output.push(String(d)));
      run.on("close", (c) => done(c ?? 1));
    });
    const text = output.join("");
    const r = parseRun(text, code === 0);
    results.push(r);
    console.log(`run ${i}: ${r.passed ? "passed" : "failed"}, ${r.actions} copies and dictations, ${r.drops} drops, problems ${JSON.stringify(r.problems)} (load ${before} before, ${load()} after)`);
    for (const line of text.split("\n")) {
      if (/stress: .*(ended:|herdr-voice: |hello answered in)/.test(line)) console.log(`  ${line.trim().replace(/^stress: /, "")}`);
      // Why a path failed: the first line of each error.
      else if (/^\s*Error: /.test(line)) console.log(`  ${line.trim().slice(0, 300)}`);
    }
  }
  console.log(summary(results));
  return results.every((r) => r.passed) ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
