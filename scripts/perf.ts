// The nightly performance measurement (nightly-performance design 5), run by `just perf-run`, which first fetches
// the models of metrics.json's `models` into $XDG_CACHE_HOME/earful-test-models/; a run without them fails, naming
// each missing file.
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
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./lib/repo.ts";
import { cacheFolder } from "./model-cache.ts";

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

/** The model files the model metrics use (metrics.json's `models`), which `just perf-run` fetches. */
export const perfModels: string[] = Object.entries(
  (JSON.parse(readFileSync(metricsFile, "utf8")) as { models: Record<string, string> }).models,
)
  .filter(([role]) => role !== "about")
  .map(([, file]) => file);

/** The model files of `perfModels` that are not in `dir`. */
export function missingModels(dir: string): string[] {
  return perfModels.filter((file) => !existsSync(join(dir, file)));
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

// ---- The comparison (design 8) ---------------------------------------------------------------------------------

/** One night of one source: each metric's median over the night's runs, and a same-night re-run if there was one. */
export interface Night {
  /** `owner-<id>` or `github`. */
  source: string;
  cpu_model?: string;
  /** The night's date, YYYY-MM-DD. */
  night: string;
  commit: string;
  valid: boolean;
  reason?: string;
  metrics: Record<string, number>;
  /** The re-run of design 8: the last good night's commit (`base`) and tonight's (`head`), interleaved. */
  rerun?: { base: Record<string, number>; head: Record<string, number> };
}

/**
 * What the issues say about a metric. `frozen` is the open issue's reference, `null` when it was confirmed on its
 * budget alone; `since` is the date a person last closed one: nights from that date on make the reference.
 */
export interface MetricState {
  frozen?: number | null;
  since?: string;
}

export interface Assessment {
  metric: string;
  /**
   * `ok`; `suspect` (worse tonight, not yet confirmed); `confirmed` (open an issue); `regressed` (an issue is open
   * and the metric is still worse); `recovered` (close it); `invalid` (tonight's night does not count); `info` (the
   * calibration, never compared); `none` (not measured tonight).
   */
  status: "ok" | "suspect" | "confirmed" | "regressed" | "recovered" | "invalid" | "info" | "none";
  tonight?: number;
  reference?: number;
  /** tonight / reference − 1; none when the reference is 0. */
  change?: number;
  /** The dates of the good nights the reference is the median of. */
  nights?: string[];
  /** Earlier nights left out because a value was unusable, each `<date>: <why>`, for the report to name. */
  skipped?: string[];
  /** Why it is worse: against the reference, against the spec budget, or both. */
  why: ("reference" | "budget")[];
}

/** How much worse than its reference a metric may be, by kind: a share, and a floor in the metric's own unit. */
export const tolerances: Record<string, { share: number; floor: number }> = {
  time: { share: 0.1, floor: 5 },
  memory: { share: 0.05, floor: 1 },
  size: { share: 0.01, floor: 64 * 1024 },
  rate: { share: 0.1, floor: 0.5 },
  ratio: { share: 0.1, floor: 0.01 },
};

/** Nights a reference is the median of, at most and at least, and how far back they may be. */
const referenceNights = 14;
const minimumNights = 5;
const windowDays = 60;

const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

function medianOf(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** Whether `value` is worse than `reference` by more than both the share and the floor of `metric`'s kind. */
function worse(metric: Metric, value: number, reference: number): boolean {
  const t = tolerances[metric.kind];
  if (!t) return false;
  const by = metric.better === "lower" ? value - reference : reference - value;
  return by > t.floor && by > reference * t.share;
}

function breaksBudget(metric: Metric, value: number): boolean {
  return (metric.budget?.max !== undefined && value > metric.budget.max) || (metric.budget?.min !== undefined && value < metric.budget.min);
}

/** Why a night's value of `metric` is unusable (not a finite number of at least 0), or undefined when it is fine. */
function badValue(metric: string, n: Night): string | undefined {
  const bad = (v: unknown) => v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0);
  if (bad(n.metrics[metric])) return `${metric} is ${String(n.metrics[metric])}`;
  for (const v of [n.rerun?.base[metric], n.rerun?.head[metric]]) if (bad(v)) return `${metric} is ${String(v)} in the re-run`;
  return undefined;
}

/**
 * The comparison of one metric (design 8) on the last of `nights`, against that source's earlier nights on the same
 * CPU model. Each night's reference is the median of the last 14 good, valid nights of the 60 days before it (both
 * ends included), from `since` on; with fewer than 5, the last reference is kept, and before there was one only the
 * spec budget counts. A good night is a valid one on which the metric was neither worse nor cleared by a re-run, so
 * a step up never becomes the reference while a night before it is in `nights`. Suspect on two consecutive valid
 * nights (invalid and missing ones skipped), or again in the night's re-run, is confirmed; a re-run that is not
 * slower clears the night, one that lacks the metric counts as none. With an open issue (`frozen`), the frozen
 * reference and the budget decide, and two consecutive valid nights within both recover.
 */
export function assess(metric: Metric, nights: Night[], state: MetricState): Assessment {
  const all = [...nights].sort((a, b) => a.night.localeCompare(b.night));
  const tonight = all.at(-1);
  const out: Assessment = { metric: metric.name, status: "none", why: [] };
  if (!tonight) return out;
  // Values are checked when a night is written; one that slips through fails loudly tonight, and is skipped and
  // named in an earlier night, so a single bad artifact cannot break the metric for the 90 days it is kept.
  const tonightBad = badValue(metric.name, tonight);
  if (tonightBad) throw new Error(`perf: ${tonightBad} on ${tonight.night}; a night holds only finite values of at least 0`);
  const skipped: string[] = [];
  const sorted = all.filter((n) => {
    const why = n === tonight ? undefined : badValue(metric.name, n);
    if (why) skipped.push(`${n.night}: ${why}`);
    return !why;
  });
  if (skipped.length) out.skipped = skipped;
  out.tonight = tonight.metrics[metric.name];
  if (metric.kind === "calibration") return { ...out, status: "info" };
  if (!tonight.valid) return { ...out, status: "invalid" };
  if (out.tonight === undefined) return out;
  // Tonight always counts: a close on tonight's date accepts tonight's numbers too.
  const earlier = sorted.slice(0, -1).filter(
    (n) =>
      n.source === tonight.source &&
      n.cpu_model === tonight.cpu_model &&
      (state.since === undefined || n.night >= state.since) &&
      n.valid &&
      n.metrics[metric.name] !== undefined,
  );
  const mine = [...earlier, tonight];
  const why = (value: number, reference: number | undefined) => {
    const w: Assessment["why"] = [];
    if (reference !== undefined && worse(metric, value, reference)) w.push("reference");
    if (breaksBudget(metric, value)) w.push("budget");
    return w;
  };
  const change = (value: number, reference: number | undefined) => (reference === undefined || reference === 0 ? undefined : value / reference - 1);

  if (state.frozen !== undefined) {
    const reference = state.frozen ?? undefined;
    const within = (n: Night) => why(n.metrics[metric.name], reference).length === 0;
    const lastTwo = mine.slice(-2);
    const status = lastTwo.length === 2 && lastTwo.every(within) ? "recovered" : "regressed";
    return { ...out, status, reference, change: change(out.tonight, reference), why: why(out.tonight, reference) };
  }

  // Walk the nights in order: each one's reference comes from the good nights before it, or the last one there was.
  const good: Night[] = [];
  let kept: { reference: number; nights: string[] } | undefined;
  let previousSuspect = false;
  let last: Assessment = out;
  for (const n of mine) {
    const value = n.metrics[metric.name];
    const pool = good.filter((g) => day(n.night) - day(g.night) <= windowDays).slice(-referenceNights);
    if (pool.length >= minimumNights) kept = { reference: medianOf(pool.map((g) => g.metrics[metric.name])), nights: pool.map((g) => g.night) };
    const reference = kept?.reference;
    const w = why(value, reference);
    let status: Assessment["status"] = w.length ? "suspect" : "ok";
    let cleared = false;
    const base = n.rerun?.base[metric.name];
    const head = n.rerun?.head[metric.name];
    if (status === "suspect" && base !== undefined && head !== undefined) {
      if (worse(metric, head, base) || breaksBudget(metric, head)) status = "confirmed";
      else {
        status = "ok";
        cleared = true;
      }
    } else if (status === "suspect" && previousSuspect) status = "confirmed";
    previousSuspect = status === "suspect" || status === "confirmed";
    if (status === "ok" && !cleared) good.push(n);
    last = { ...out, tonight: value, status, reference, nights: kept?.nights, change: change(value, reference), why: cleared ? [] : w };
  }
  return last;
}

/** What an issue body freezes (design 10a): the reference (`null` for a budget-only regression), its nights, and when the regression began. */
export interface FrozenReference {
  metric: string;
  reference: number | null;
  nights: string[];
  began: string;
}

/** JSON with its keys sorted at every level and no spaces, so the same fields always hash the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The workflow's block for a frozen reference in an issue body (design 10a): a fenced block that starts
 * `perf-reference v1`, the canonical JSON, and its SHA-256. The hash is unkeyed, so it detects accidental edits
 * only; who can edit the body (maintainers and the workflow's bot) is the trust boundary.
 */
export function referenceBlock(frozen: FrozenReference): string {
  const json = canonical({ metric: frozen.metric, reference: frozen.reference, nights: frozen.nights, began: frozen.began });
  return `\`\`\`perf-reference v1\n${json}\nsha256:${sha256(json)}\n\`\`\``;
}

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** A block's JSON line, when it is exactly the canonical form of the four fields with the right types. */
function parseFrozen(json: string): FrozenReference | undefined {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return undefined;
  }
  const f = v as Partial<FrozenReference> | null;
  if (!f || typeof f !== "object" || Array.isArray(f) || Object.keys(f).length !== 4) return undefined;
  if (typeof f.metric !== "string" || !isDay(f.began) || !Array.isArray(f.nights) || !f.nights.every(isDay)) return undefined;
  if (f.reference !== null && (typeof f.reference !== "number" || !Number.isFinite(f.reference) || f.reference < 0)) return undefined;
  if (canonical(f) !== json) return undefined;
  return f as FrozenReference;
}

/**
 * The frozen reference of `metric` in an issue body, from the workflow's own block: `missing` when the body has no
 * `perf-reference` block, `tampered` when any block is malformed, fails its hash, is of another version, or when
 * the metric has none or more than one.
 */
export function readReferenceBlock(body: string, metric: string): FrozenReference | "tampered" | "missing" {
  // The web editor saves a body with CRLF; the hash covers only the JSON line.
  body = body.replace(/\r\n/g, "\n");
  const blocks = [...body.matchAll(/^```perf-reference(.*)$([\s\S]*?)^```$/gm)];
  if (blocks.length === 0) return /perf-reference/.test(body) ? "tampered" : "missing";
  const found: FrozenReference[] = [];
  for (const [, version, inside] of blocks) {
    const lines = inside.split("\n").filter((l, i, all) => !(l === "" && (i === 0 || i === all.length - 1)));
    if (version !== " v1" || lines.length !== 2) return "tampered";
    const [json, hash] = lines;
    const frozen = parseFrozen(json);
    if (!frozen || hash !== `sha256:${sha256(json)}`) return "tampered";
    if (frozen.metric === metric) found.push(frozen);
  }
  return found.length === 1 ? found[0] : "tampered";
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
  const cache = process.env.XDG_CACHE_HOME;
  if (!cache) {
    console.error("perf-run: XDG_CACHE_HOME is not set; run it through `just perf-run`");
    process.exit(1);
  }
  const models = join(cache, cacheFolder);
  const missing = missingModels(models);
  if (missing.length) {
    console.error(`perf-run: ${missing.join(", ")} missing from ${models}; \`just perf-run\` fetches them`);
    process.exit(1);
  }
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
      { cwd: repoRoot, stdio: "inherit", env: { ...process.env, EARFUL_PERF: "1", EARFUL_PERF_OUT: out, EARFUL_PERF_MODELS: models } },
    );
    if (r.status !== 0) {
      console.error(`perf-run: run ${i} failed`);
      process.exit(1);
    }
    texts.push(readFileSync(out, "utf8"));
  }
  const { problems, samples } = checkRuns(texts, readMetrics(), ["test-mode", "model"]);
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
