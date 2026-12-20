// A night on GitHub's runner (nightly-performance design 12, task 3.2): the night file, the window of earlier nights
// read with a fake gh, and the summary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cpuModel, lastCommit, nightFrom, readWindow, summary } from "./perf.ts";
import type { Assessment, Metric, Night } from "./perf.ts";

const info = { source: "github", cpu_model: "AMD EPYC 7763 64-Core Processor", image: "ubuntu24/20261214.1", commit: "c".repeat(40), night: "2026-12-21" };

test("a night holds each metric's median over the runs, and is invalid when a metric's spread is over 20%", () => {
  const n = nightFrom({ runs: 3, samples: { exit_ms: [20, 22, 21], level_rate_hz: [10, 10, 10] } }, info);
  assert.deepEqual(n, { schema: 1, ...info, valid: true, metrics: { exit_ms: 21, level_rate_hz: 10 }, runs: { exit_ms: [20, 22, 21], level_rate_hz: [10, 10, 10] } });
  const noisy = nightFrom({ runs: 3, samples: { exit_ms: [20, 30, 21] } }, info);
  assert.equal(noisy.valid, false);
  assert.equal(noisy.reason, "spread");
});

test("the CPU model comes from /proc/cpuinfo", () => {
  assert.equal(cpuModel("processor\t: 0\nvendor_id\t: AuthenticAMD\nmodel name\t: AMD EPYC 7763 64-Core Processor\nflags\t: fpu\n"), "AMD EPYC 7763 64-Core Processor");
  assert.equal(cpuModel("processor\t: 0\n"), undefined);
});

/** A fake gh: the listed runs of perf.yml, each run's artifacts, and the night each one downloads. */
function fakeGh(runs: { id: number; branch: string; created: string; night?: Partial<Night>; expired?: boolean }[]) {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    if (args[0] === "api" && args[1].includes("/workflows/perf.yml/runs")) {
      return JSON.stringify({ workflow_runs: runs.map((r) => ({ id: r.id, head_branch: r.branch, created_at: `${r.created}T04:00:00Z` })) });
    }
    const artifacts = args[1]?.match(/\/runs\/(\d+)\/artifacts$/);
    if (args[0] === "api" && artifacts) {
      const r = runs.find((x) => x.id === Number(artifacts[1]));
      return JSON.stringify({ artifacts: r?.night ? [{ name: "night", expired: r.expired ?? false }] : [] });
    }
    if (args[0] === "run" && args[1] === "download") {
      const r = runs.find((x) => x.id === Number(args[2]));
      writeFileSync(join(args[args.indexOf("-D") + 1], "night.json"), JSON.stringify({ schema: 1, ...info, valid: true, metrics: { exit_ms: 20 }, runs: {}, ...r?.night }));
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls };
}

test("the window holds only main's nights of the 90 days artifacts are kept, from the same source and CPU model", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-window-"));
  const { gh, calls } = fakeGh([
    { id: 1, branch: "main", created: "2026-12-20", night: { night: "2026-12-20" } },
    { id: 2, branch: "feature", created: "2026-12-19", night: { night: "2026-12-19", metrics: { exit_ms: 1 } } },
    { id: 3, branch: "main", created: "2026-09-01", night: { night: "2026-09-01" } },
    { id: 10, branch: "main", created: "2026-10-01", night: { night: "2026-10-01" } },
    { id: 4, branch: "main", created: "2026-12-18", night: { night: "2026-12-18", cpu_model: "Intel Xeon 8370C" } },
    { id: 5, branch: "main", created: "2026-12-17", night: { night: "2026-12-17", source: "owner-1" } },
    { id: 6, branch: "main", created: "2026-12-16", night: { night: "2026-12-16" }, expired: true },
    { id: 7, branch: "main", created: "2026-12-15" },
    { id: 8, branch: "main", created: "2026-12-14", night: { night: "2026-12-14", metrics: { exit_ms: Number.NaN } } },
    { id: 9, branch: "main", created: "2026-12-13", night: { night: "2026-12-13" } },
  ]);
  const window = readWindow(gh, "dafrick/herdr-voice", { source: "github", cpu_model: info.cpu_model, today: "2026-12-21" }, dir);
  assert.deepEqual(window.map((n) => n.night), ["2026-10-01", "2026-12-13", "2026-12-20"]);
  // The branch run and the one older than 90 days are never downloaded.
  const downloaded = calls.filter((c) => c[1] === "download").map((c) => c[2]);
  assert.ok(!downloaded.includes("2") && !downloaded.includes("3"), String(downloaded));
  assert.equal(lastCommit(window), info.commit);
  assert.equal(lastCommit([]), undefined);
  rmSync(dir, { recursive: true });
});

test("the summary is one table, with the CPU model in a code span stripped of backticks and newlines", () => {
  const metrics = [{ name: "exit_ms", unit: "ms", kind: "time", better: "lower", max: 600000, budget: { max: 1000 } }] as Metric[];
  const a: Assessment[] = [{ metric: "exit_ms", status: "suspect", tonight: 26, reference: 20, change: 0.3, why: ["reference"] }];
  const text = summary("github", "AMD `EPYC`\nevil", a, metrics);
  assert.match(text, /^## Nightly performance: github on `AMD EPYC evil`$/m);
  assert.match(text, /^\| metric \| tonight \| reference \| change \| budget \| status \|$/m);
  assert.match(text, /^\| `exit_ms` \| 26 ms \| 20 ms \| \+30\.0% \| ≤ 1000 \| suspect \|$/m);
  assert.doesNotMatch(text, /Skipped/);
  // Earlier nights with an unusable value are named, so a bad artifact is seen.
  const skipped = summary("github", undefined, [{ ...a[0], skipped: ["2026-12-01: exit_ms is Infinity"] }], metrics);
  assert.match(skipped, /^Skipped earlier nights: 2026-12-01 \(`exit_ms`\)\.$/m);
});
