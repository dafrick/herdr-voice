// The nightly performance measurement (nightly-performance design 5), run by `just perf-run`.
//
//   node scripts/perf.ts run [--runs N]   build Earful's perf target in release mode, run it N times (1 to 5,
//                                         default 5), check every run's lines and write .dev/perf/runs.json
//
// runs.json holds only the measurements, each metric's samples in run order. The night that is compared and
// reported (design 10a: schema, machine, commit, validity) is built from it by perf.yml (task 3.2) and by the
// owner's machine's nightly.sh (task 3.4).
//
// Each run is one `cargo test` of modules/earful/tests/perf/, one test at a time, writing one JSON line per metric
// to its own file. The runs must each record the same metrics, once, by the names, units and bounds of
// modules/earful/tests/perf/metrics.json, and every metric there that needs only the test-mode build.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./lib/repo.ts";

export interface Metric {
  name: string;
  unit: string;
  max: number;
  better: "lower" | "higher";
  kind: string;
  /** What a run needs to measure it: always ("test-mode"), the real models, a Vulkan device, or the release build. */
  needs: "test-mode" | "model" | "gpu" | "release";
  budget?: { min?: number; max?: number };
}

const metricsFile = join(repoRoot, "modules/earful/tests/perf/metrics.json");

/** The fixed list of metrics. */
export function readMetrics(file = metricsFile): Metric[] {
  return (JSON.parse(readFileSync(file, "utf8")) as { metrics: Metric[] }).metrics;
}

/**
 * The problems in a set of runs (each the text of its output file), and each metric's samples, in run order. A
 * run must record every metric whose needs are in `have`, and the metrics of the first run.
 */
export function checkRuns(
  runs: string[],
  metrics: Metric[],
  have: Metric["needs"][] = ["test-mode"],
): { problems: string[]; samples: Record<string, number[]> } {
  const byName = new Map(metrics.map((m) => [m.name, m]));
  const problems: string[] = [];
  const samples: Record<string, number[]> = {};
  let first: Set<string> | undefined;
  runs.forEach((text, r) => {
    const run = `run ${r + 1}`;
    const seen = new Set<string>();
    text.split("\n").forEach((raw, l) => {
      if (!raw.trim()) return;
      const at = `${run}, line ${l + 1}`;
      let rec: { metric?: unknown; value?: unknown; unit?: unknown };
      try {
        rec = JSON.parse(raw);
      } catch {
        problems.push(`${at}: not a JSON line`);
        return;
      }
      const name = String(rec.metric);
      const m = byName.get(name);
      if (!m) return void problems.push(`${at}: ${name} is not in metrics.json`);
      if (rec.unit !== m.unit) return void problems.push(`${at}: ${name} is in ${m.unit}, not ${String(rec.unit)}`);
      if (typeof rec.value !== "number" || !Number.isFinite(rec.value)) return void problems.push(`${at}: ${name} has no finite value`);
      if (rec.value < 0 || rec.value > m.max) return void problems.push(`${at}: ${name} = ${rec.value} is outside 0..${m.max}`);
      if (seen.has(name)) return void problems.push(`${at}: ${name} is recorded twice`);
      seen.add(name);
      (samples[name] ??= []).push(rec.value);
    });
    if (!text.trim()) return void problems.push(`${run}: no metric recorded`);
    if (seen.size === 0) return;
    const missing = metrics.filter((m) => have.includes(m.needs) && !seen.has(m.name)).map((m) => m.name);
    if (missing.length) problems.push(`${run}: ${missing.sort().join(", ")} not recorded`);
    first ??= seen;
    const extra = [...seen].filter((n) => !first?.has(n)).sort();
    const lacks = [...first].filter((n) => !seen.has(n) && !missing.includes(n)).sort();
    if (extra.length) problems.push(`${run}: records ${extra.join(", ")}, which the first run did not`);
    if (lacks.length) problems.push(`${run}: lacks ${lacks.join(", ")}, which the first run recorded`);
  });
  return { problems, samples };
}

const outDir = join(repoRoot, ".dev/perf");

/** The most runs a night holds (design 10a). */
const maxRuns = 5;

/** The number of runs `args` ask for (`run [--runs N]`), or undefined when they are not a valid command. */
export function runCount(args: string[]): number | undefined {
  const [command, ...rest] = args;
  if (command !== "run") return undefined;
  if (rest.length === 0) return maxRuns;
  if (rest.length !== 2 || rest[0] !== "--runs" || !/^[1-9][0-9]*$/.test(rest[1])) return undefined;
  const n = Number(rest[1]);
  return n <= maxRuns ? n : undefined;
}

function run(count: number): void {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const texts: string[] = [];
  for (let i = 1; i <= count; i++) {
    const out = join(outDir, `run-${i}.jsonl`);
    writeFileSync(out, "");
    console.log(`perf-run: run ${i} of ${count}`);
    const r = spawnSync(
      "cargo",
      ["test", "--locked", "--release", "--manifest-path", "modules/earful/Cargo.toml", "-p", "earful", "--features", "test-mode", "--test", "perf", "--", "--test-threads=1"],
      { cwd: repoRoot, stdio: "inherit", env: { ...process.env, EARFUL_PERF: "1", EARFUL_PERF_OUT: out } },
    );
    if (r.status !== 0) {
      console.error(`perf-run: run ${i} failed`);
      process.exit(1);
    }
    texts.push(readFileSync(out, "utf8"));
  }
  const { problems, samples } = checkRuns(texts, readMetrics());
  for (const p of problems) console.error(`perf-run: ${p}`);
  if (problems.length) process.exit(1);
  const sorted = Object.fromEntries(Object.entries(samples).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(join(outDir, "runs.json"), `${JSON.stringify({ runs: count, samples: sorted }, null, 2)}\n`);
  console.log(`perf-run: ${Object.keys(samples).length} metrics, ${count} runs, in .dev/perf/runs.json`);
}

if (import.meta.main) {
  const count = runCount(process.argv.slice(2));
  if (count === undefined) {
    console.error(`usage: node scripts/perf.ts run [--runs N], N from 1 to ${maxRuns}`);
    process.exit(2);
  }
  run(count);
}
