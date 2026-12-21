// A night on GitHub's runner (nightly-performance design 12, task 3.2): the night file, the window of earlier nights
// read with a fake gh, and the summary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cpuModel, lastCommit, nightFrom, readWindow, skipsTonight, summary } from "./perf.ts";
import type { Assessment, Metric, Night } from "./perf.ts";

const info = { source: "github", cpu_model: "AMD EPYC 7763 64-Core Processor", image: "ubuntu24/20261214.1", commit: "c".repeat(40), night: "2026-12-21" };

const kinds = [
  { name: "exit_ms", unit: "ms", max: 600000, better: "lower", kind: "time" },
  { name: "state_burst_late_ms", unit: "ms", max: 600000, better: "lower", kind: "time" },
  { name: "level_rate_hz", unit: "hz", max: 1000, better: "higher", kind: "rate" },
] as Metric[];

test("a night holds each metric's median over the runs; a noisy metric is left out, and the night stays valid", () => {
  const n = nightFrom({ runs: 3, samples: { exit_ms: [20, 22, 21], level_rate_hz: [10, 10, 10] } }, info, kinds);
  assert.deepEqual(n, { schema: 1, ...info, valid: true, metrics: { exit_ms: 21, level_rate_hz: 10 }, runs: { exit_ms: [20, 22, 21], level_rate_hz: [10, 10, 10] } });
  // Over 20% and over the kind's floor (5 ms for times): that metric does not count tonight, the others do.
  const noisy = nightFrom({ runs: 3, samples: { exit_ms: [20, 30, 21], level_rate_hz: [10, 10, 10] } }, info, kinds);
  assert.equal(noisy.valid, true);
  assert.deepEqual(noisy.metrics, { level_rate_hz: 10 });
  assert.deepEqual(noisy.noisy, ["exit_ms"]);
  assert.deepEqual(noisy.runs.exit_ms, [20, 30, 21]);
  // A few milliseconds of jitter is +50% of 3 ms, but under the floor: not noisy.
  const small = nightFrom({ runs: 3, samples: { state_burst_late_ms: [2, 3, 4] } }, info, kinds);
  assert.deepEqual(small.metrics, { state_burst_late_ms: 3 });
  assert.equal(small.noisy, undefined);
});

test("the CPU model comes from /proc/cpuinfo", () => {
  assert.equal(cpuModel("processor\t: 0\nvendor_id\t: AuthenticAMD\nmodel name\t: AMD EPYC 7763 64-Core Processor\nflags\t: fpu\n"), "AMD EPYC 7763 64-Core Processor");
  assert.equal(cpuModel("processor\t: 0\n"), undefined);
});

/** A fake gh: the listed runs of perf.yml, each run's artifacts, and the night each one downloads. */
function fakeGh(runs: { id: number; branch: string; created: string; night?: Partial<Night>; expired?: boolean; event?: string }[], workflow = "perf.yml") {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    if (args[0] === "api" && args[1].includes(`/workflows/${workflow}/runs`)) {
      // GitHub's pages: per_page runs each, newest first, from `page` (1 by default).
      const perPage = Number(args[1].match(/per_page=(\d+)/)?.[1] ?? 30);
      const page = Number(args[1].match(/[?&]page=(\d+)/)?.[1] ?? 1);
      const listed = [...runs].sort((a, b) => b.created.localeCompare(a.created)).slice((page - 1) * perPage, page * perPage);
      return JSON.stringify({ workflow_runs: listed.map((r) => ({ id: r.id, head_branch: r.branch, event: r.event ?? "schedule", created_at: `${r.created}T04:00:00Z` })) });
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
    { id: 11, branch: "main", created: "2026-12-12", night: { night: "2026-12-12" }, event: "pull_request" },
  ]);
  const window = readWindow(gh, "dafrick/herdr-voice", { source: "github", cpu_model: info.cpu_model, today: "2026-12-21" }, dir);
  assert.deepEqual(window.map((n) => n.night), ["2026-10-01", "2026-12-13", "2026-12-20"]);
  // The branch run, the pull request's and the one older than 90 days are never downloaded.
  const downloaded = calls.filter((c) => c[1] === "download").map((c) => c[2]);
  assert.ok(!downloaded.includes("2") && !downloaded.includes("3") && !downloaded.includes("11"), String(downloaded));
  assert.equal(lastCommit(window), info.commit);
  assert.equal(lastCommit([]), undefined);
  rmSync(dir, { recursive: true });
});

test("the window reads every page of runs, so the oldest nights of the 90 days stay in", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-window-"));
  // 150 runs, several a day, within the 90 days; only the oldest has a night.
  const at = (i: number) => new Date(Date.UTC(2026, 11, 20) - Math.floor(i / 2) * 86_400_000).toISOString().slice(0, 10);
  const runs = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, branch: "main", created: at(i), ...(i === 149 ? { night: { night: at(i) } } : {}) }));
  const { gh, calls } = fakeGh(runs);
  assert.deepEqual(readWindow(gh, "o/r", { source: "github", cpu_model: info.cpu_model, today: "2026-12-21" }, dir).map((n) => n.night), [at(149)]);
  assert.ok(calls.some((c) => /[?&]page=2/.test(c[1] ?? "")), "page 2 was listed");
  rmSync(dir, { recursive: true });
});

test("the window keeps one night per date, the newest run's", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-window-"));
  const { gh } = fakeGh([
    { id: 2, branch: "main", created: "2026-12-20", night: { night: "2026-12-20", metrics: { exit_ms: 30 } } },
    { id: 1, branch: "main", created: "2026-12-19", night: { night: "2026-12-20", metrics: { exit_ms: 10 } } },
  ]);
  const window = readWindow(gh, "o/r", { source: "github", cpu_model: info.cpu_model, today: "2026-12-21" }, dir);
  assert.deepEqual(window.map((n) => n.metrics.exit_ms), [30]);
  rmSync(dir, { recursive: true });
});

test("the owner's window comes from perf-ingest.yml's runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-window-"));
  const owner = { source: "owner-1", cpu_model: info.cpu_model };
  const { gh } = fakeGh([{ id: 1, branch: "main", created: "2026-12-20", night: { night: "2026-12-20", ...owner }, event: "workflow_dispatch" }], "perf-ingest.yml");
  assert.deepEqual(readWindow(gh, "o/r", { ...owner, today: "2026-12-21" }, dir, "perf-ingest.yml").map((n) => n.night), ["2026-12-20"]);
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

test("the summary lists a noisy metric with its run range as left out, apart from one never measured", () => {
  const metrics = [
    { name: "exit_ms", unit: "ms", kind: "time", better: "lower", max: 600000, budget: { max: 1000 } },
    { name: "stop_to_text_ms.tiny", unit: "ms", kind: "time", better: "lower", max: 600000 },
    { name: "rtf.tiny", unit: "ratio", kind: "ratio", better: "lower", max: 100 },
  ] as Metric[];
  const a: Assessment[] = [{ metric: "exit_ms", status: "ok", tonight: 20, why: [] }];
  const night = { noisy: ["stop_to_text_ms.tiny", "not-a-metric"], runs: { "stop_to_text_ms.tiny": [613.66, 441.13, 590.56, 434.47, 557.5], exit_ms: [20, 20] } };
  const text = summary("github", undefined, a, metrics, night);
  // A row of its own, with the range and the status saying it was left out, not a value.
  assert.match(text, /^\| `stop_to_text_ms\.tiny` \| 434\.47–613\.66 ms \| – \| – \| – \| noisy: left out \|$/m);
  assert.match(text, /^Left out tonight as noisy \(their runs spread over 20% and over the kind's floor\): `stop_to_text_ms\.tiny` \(434\.47–613\.66 ms\)\.$/m);
  // A metric never measured has no row at all, and a name not in metrics.json is never shown.
  assert.doesNotMatch(text, /rtf\.tiny|not-a-metric/);
  assert.doesNotMatch(summary("github", undefined, a, metrics), /noisy/);
});

test("an unchanged GitHub night is skipped before the models are fetched", () => {
  const window = [{ source: "github", night: "2026-12-20", commit: "a".repeat(40), valid: true, metrics: { exit_ms: 1 } }] as Night[];
  assert.equal(skipsTonight("github", "a".repeat(40), window), true);
  assert.equal(skipsTonight("github", "b".repeat(40), window), false);
  assert.equal(skipsTonight("github", "a".repeat(40), []), false);
  // Only GitHub skips: an owner's machine always measures.
  assert.equal(skipsTonight("owner-1", "a".repeat(40), window), false);
  // The recipe leaves the fetch to perf.ts, which fetches only for a night it measures.
  const recipe = readFileSync(new URL("../justfile", import.meta.url), "utf8").split("\nperf-run:\n")[1].split("\n\n")[0];
  assert.doesNotMatch(recipe, /model-cache/);
});
