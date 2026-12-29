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
// modules/earful/tests/perf/metrics.json, and every metric there this machine measures: the GPU ones only where
// /dev/dri has a render node and the Vulkan engine worker, built for them then, finds a GPU it would use.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "./lib/repo.ts";
import { cacheFolder } from "./model-cache.ts";

export interface Metric {
  name: string;
  unit: string;
  max: number;
  better: "lower" | "higher";
  kind: string;
  /**
   * What a run needs to measure it: always ("test-mode"), the release engine worker, which `just perf-run` always
   * builds ("worker"), the real models, a Vulkan GPU, or the release build.
   */
  needs: "test-mode" | "worker" | "model" | "gpu" | "release";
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

/** Whether `dir` (the GPU device folder, `/dev/dri`) holds a render node: only then is the Vulkan worker built and probed. */
export function hasRenderNode(dir = "/dev/dri"): boolean {
  try {
    return readdirSync(dir).some((name) => name.startsWith("renderD"));
  } catch {
    return false;
  }
}

/** What a run measures: the test-mode, release worker and model metrics always, the GPU ones where there is a GPU. */
export function measured(gpu: boolean): Metric["needs"][] {
  return gpu ? ["test-mode", "worker", "model", "gpu"] : ["test-mode", "worker", "model"];
}

/**
 * The answer of the Vulkan worker's probe (the perf target's `worker::gpu_probe`): `yes: <device>` when it started,
 * confined, and listed a GPU the service would load onto, else `no: <why>`.
 */
export function gpuProbe(text: string): { gpu: boolean; why: string } {
  const m = /^(yes|no): (.+)$/.exec(text.trim());
  if (!m) return { gpu: false, why: "the probe gave no answer" };
  return { gpu: m[1] === "yes", why: m[2] };
}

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
  /** The metrics left out of `metrics` tonight because their runs were too far apart. */
  noisy?: string[];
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
  /** The first night of the current run of suspect nights, its commit, and the last good night's commit before it. */
  began?: string;
  badCommit?: string;
  goodCommit?: string;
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
/** How long a night's artifact is kept (design 7). */
const keptDays = 90;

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
  let streak: Night | undefined;
  let lastGood: Night | undefined;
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
    const worseTonight = status === "suspect" || status === "confirmed";
    if (worseTonight && !previousSuspect) streak = n;
    if (!worseTonight) streak = undefined;
    previousSuspect = worseTonight;
    if (status === "ok" && !cleared) {
      good.push(n);
      lastGood = n;
    }
    last = { ...out, tonight: value, status, reference, nights: kept?.nights, change: change(value, reference), why: cleared ? [] : w };
    if (streak) Object.assign(last, { began: streak.night, badCommit: streak.commit, ...(lastGood ? { goodCommit: lastGood.commit } : {}) });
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

// ---- A night, its window and its summary (design 12) -------------------------------------------------------------

/** A night as stored in its `night.json` artifact: the medians `assess` reads, and every run's sample. */
export interface NightFile extends Night {
  schema: 1;
  image?: string;
  /** When the machine's token expires, as GitHub said (design 10a). */
  token_expires?: string;
  runs: Record<string, number[]>;
}

/** The largest spread of a metric over a night's runs, (max − min) / median, before it is noisy. */
const maxSpread = 0.2;

/**
 * The metrics too noisy to count tonight (design 11): a spread over 20% of the median and over the kind's floor
 * (design 8), so a millisecond of jitter on a few milliseconds is not noise. A noisy metric is left out of the
 * night; the night's other metrics still count.
 */
export function noisyMetrics(samples: Record<string, number[]>, metrics: Metric[]): string[] {
  return Object.entries(samples)
    .filter(([name, values]) => {
      const range = Math.max(...values) - Math.min(...values);
      const floor = tolerances[metrics.find((m) => m.name === name)?.kind ?? ""]?.floor ?? 0;
      return range > floor && range > medianOf(values) * maxSpread;
    })
    .map(([name]) => name)
    .sort();
}

/** A night from `runs.json` (`{runs, samples}`): each metric's median, but for the noisy ones, which are listed. */
export function nightFrom(
  runs: { runs: number; samples: Record<string, number[]> },
  about: { source: string; cpu_model?: string; image?: string; commit: string; night: string },
  metrics: Metric[],
): NightFile {
  const noisy = noisyMetrics(runs.samples, metrics);
  const medians = Object.fromEntries(Object.entries(runs.samples).filter(([name]) => !noisy.includes(name)).map(([name, values]) => [name, medianOf(values)]));
  return { schema: 1, ...about, valid: true, metrics: medians, ...(noisy.length ? { noisy } : {}), runs: runs.samples };
}

/** The CPU model `/proc/cpuinfo` names. */
export function cpuModel(cpuinfo: string): string | undefined {
  return cpuinfo.match(/^model name\s*:\s*(.+?)\s*$/m)?.[1];
}

export type Gh = (args: string[]) => string;

const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** A downloaded night, or undefined when it lacks what the comparison reads (the full schema is perf-ingest's). */
export function asNight(v: unknown): Night | undefined {
  const n = v as Partial<Night> | null;
  if (!n || typeof n !== "object" || typeof n.source !== "string" || !isDate(n.night) || typeof n.valid !== "boolean") return undefined;
  if (typeof n.commit !== "string" || !/^[0-9a-f]{40}$/.test(n.commit)) return undefined;
  if (!n.metrics || typeof n.metrics !== "object" || !Object.values(n.metrics).every((x) => typeof x === "number" && Number.isFinite(x))) return undefined;
  if (n.noisy !== undefined && (!Array.isArray(n.noisy) || !n.noisy.every((x) => typeof x === "string"))) return undefined;
  return n as Night;
}

/**
 * The earlier nights the comparison reads (design 7, 8): the `night` artifacts of successful `workflow` runs on
 * `main` from the 90 days they are kept, from `want`'s source and CPU model, oldest first. All of them, not only
 * the reference's 60 days: the nights before a step up keep it out of the reference. A run on another branch is never
 * downloaded, whatever the listing's filter said.
 */
export function readWindow(gh: Gh, repo: string, want: { source: string; cpu_model?: string; today: string }, dir: string, workflow = "perf.yml", opts: { anyCpu?: boolean } = {}): Night[] {
  // Every page of the 90 days, newest first: two runs a day pass one page long before the oldest night expires.
  const since = new Date(Date.parse(`${want.today}T00:00:00Z`) - keptDays * 86_400_000).toISOString().slice(0, 10);
  type Run = { id: number; head_branch: string; event: string; created_at: string };
  const listed = { workflow_runs: [] as Run[] };
  for (let page = 1; ; page++) {
    const r = JSON.parse(gh(["api", `repos/${repo}/actions/workflows/${workflow}/runs?branch=main&status=success&created=%3E%3D${since}&per_page=100&page=${page}`])) as { workflow_runs: Run[] };
    listed.workflow_runs.push(...r.workflow_runs);
    if (r.workflow_runs.length < 100 || page >= 50) break;
  }
  const nights: Night[] = [];
  for (const run of listed.workflow_runs) {
    // Only main's scheduled or dispatched runs (design 10a): a run on another branch, or a pull request's, cannot plant a night.
    if (run.head_branch !== "main" || !["schedule", "workflow_dispatch"].includes(run.event) || day(want.today) - day(run.created_at.slice(0, 10)) > keptDays) continue;
    const artifacts = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${run.id}/artifacts`])) as { artifacts: { name: string; expired: boolean }[] };
    if (!artifacts.artifacts.some((a) => a.name === "night" && !a.expired)) continue;
    const into = join(dir, String(run.id));
    mkdirSync(into, { recursive: true });
    gh(["run", "download", String(run.id), "-R", repo, "-n", "night", "-D", into]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(into, "night.json"), "utf8"));
    } catch {
      continue;
    }
    const n = asNight(parsed);
    // One night per date: the newest run's (they are listed newest first), so a second copy never counts twice.
    if (n && n.source === want.source && (opts.anyCpu || n.cpu_model === want.cpu_model) && !nights.some((m) => m.night === n.night)) nights.push(n);
  }
  return nights.sort((a, b) => a.night.localeCompare(b.night));
}

/** The commit of the newest night. */
export function lastCommit(nights: Night[]): string | undefined {
  return nights.at(-1)?.commit;
}

/** Text from a night for a code span: no backticks, no line breaks. */
const span = (text: string) => `\`${text.replace(/[`\r\n]+/g, " ").replace(/\s+/g, " ").trim()}\``;

/** The earlier nights `assess` left out for an unusable value: only dates and metric names, never the value's text. */
function skippedLine(assessments: Assessment[]): string[] {
  const named = assessments.flatMap((a) => (a.skipped ?? []).map((s) => `${s.slice(0, 10)} (\`${a.metric}\`)`));
  return named.length ? [`Skipped earlier nights: ${named.join(", ")}.`, ""] : [];
}

/** A value with its unit, to six significant digits. */
export function formatValue(value: number, metric: Metric | undefined): string {
  return `${Number(value.toPrecision(6))}${metric?.unit ? ` ${metric.unit}` : ""}`;
}

/** A change against the reference in percent, signed. */
export const formatChange = (change: number) => `${change >= 0 ? "+" : ""}${(change * 100).toFixed(1)}%`;

/** A budget as `≥ min, ≤ max`, or – when there is none. */
export function formatBudget(metric: Metric | undefined): string {
  const b = metric?.budget;
  return !b ? "–" : [b.min !== undefined ? `≥ ${b.min}` : "", b.max !== undefined ? `≤ ${b.max}` : ""].filter(Boolean).join(", ");
}

/** The job summary of design 9: one table, metric by metric. */
/**
 * The summary of tonight's night. A noisy metric (`night.noisy`, with its runs) gets a row of its own with its run
 * range and the status `noisy: left out`, and a line naming it, so it is told apart from one never measured, which
 * has no row. Only names in metrics.json are shown.
 */
export function summary(
  source: string,
  cpu: string | undefined,
  assessments: Assessment[],
  metrics: Metric[],
  night: { noisy?: string[]; runs?: Record<string, number[]> } = {},
): string {
  const fmt = (v: number | undefined, m: Metric | undefined) => (v === undefined ? "–" : formatValue(v, m));
  const rows = assessments.map((a) => {
    const m = metrics.find((x) => x.name === a.metric);
    const change = a.change === undefined ? "–" : formatChange(a.change);
    return `| \`${a.metric}\` | ${fmt(a.tonight, m)} | ${fmt(a.reference, m)} | ${change} | ${formatBudget(m)} | ${a.status} |`;
  });
  const noisy = metrics.flatMap((m) => {
    const runs = night.runs?.[m.name];
    if (!night.noisy?.includes(m.name) || !runs?.length || !runs.every(Number.isFinite)) return [];
    const range = `${Number(Math.min(...runs).toPrecision(6))}–${formatValue(Math.max(...runs), m)}`;
    return [{ name: m.name, range, row: `| \`${m.name}\` | ${range} | – | – | ${formatBudget(m)} | noisy: left out |` }];
  });
  return [
    `## Nightly performance: ${source}${cpu ? ` on ${span(cpu)}` : ""}`,
    "",
    "| metric | tonight | reference | change | budget | status |",
    "|---|---|---|---|---|---|",
    ...rows,
    ...noisy.map((n) => n.row),
    "",
    ...(noisy.length
      ? [`Left out tonight as noisy (their runs spread over 20% and over the kind's floor): ${noisy.map((n) => `\`${n.name}\` (${n.range})`).join(", ")}.`, ""]
      : []),
    ...skippedLine(assessments),
  ].join("\n");
}

export function ghCli(args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(r.stderr ?? "").trim()}`);
  return r.stdout;
}

export const today = () => new Date().toISOString().slice(0, 10);

function head(): string {
  const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  if (r.status !== 0) throw new Error("git rev-parse HEAD failed");
  return r.stdout.trim();
}

/** This machine as a night describes it: `github` in GitHub Actions, else `local`; its CPU model and runner image. */
function machine(): { source: string; cpu_model?: string; image?: string } {
  const cpuinfo = existsSync("/proc/cpuinfo") ? readFileSync("/proc/cpuinfo", "utf8") : "";
  const image = process.env.ImageOS && process.env.ImageVersion ? `${process.env.ImageOS}/${process.env.ImageVersion}` : undefined;
  // The characters and length design 10a allows.
  const clean = (text: string | undefined) => text?.replace(/[^A-Za-z0-9 ._()@:-]/g, "").slice(0, 64);
  const cpu = clean(cpuModel(cpuinfo));
  return { source: process.env.GITHUB_ACTIONS === "true" ? "github" : "local", ...(cpu ? { cpu_model: cpu } : {}), ...(image ? { image: clean(image) } : {}) };
}

/** On GitHub (with GH_TOKEN): the earlier nights of `about`'s source and CPU model, from `workflow`'s artifacts. */
export function githubWindow(about: { source: string; cpu_model?: string }, workflow = "perf.yml", opts: { anyCpu?: boolean } = {}): Night[] | undefined {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo || !process.env.GH_TOKEN) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "perf-window-"));
  try {
    return readWindow(ghCli, repo, { ...about, today: today() }, dir, workflow, opts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const outDir = join(repoRoot, ".dev/perf");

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

/** Whether tonight is skipped: on GitHub, when the last night measured the same commit (design 13). */
export function skipsTonight(source: string, commit: string, window: Night[]): boolean {
  return source === "github" && lastCommit(window) === commit;
}

/** The perf target's `cargo test`, release, one test at a time; more test-runner arguments may follow. */
const perfTest = ["test", "--locked", "--release", "--manifest-path", "modules/earful/Cargo.toml", "-p", "earful", "--features", "test-mode", "--test", "perf", "--", "--test-threads=1"];

function run(count: number): void {
  const cache = process.env.XDG_CACHE_HOME;
  if (!cache) {
    console.error("perf-run: XDG_CACHE_HOME is not set; run it through `just perf-run`");
    process.exit(1);
  }
  const about = machine();
  const commit = head();
  // A night is dated by the UTC day it starts (design 12), however long it runs.
  const night = today();
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const writeNight = (night: NightFile) => writeFileSync(join(outDir, "night.json"), `${JSON.stringify(night, null, 2)}\n`);
  if (skipsTonight(about.source, commit, about.source === "github" ? (githubWindow(about) ?? []) : [])) {
    writeNight({ schema: 1, ...about, commit, night, valid: false, reason: "skipped-unchanged", metrics: {}, runs: {} });
    console.log(`perf-run: the last github night measured ${commit} too; no measurement tonight`);
    return;
  }
  // The checksummed models, fetched only for a night that is measured.
  const fetched = spawnSync("node", ["scripts/model-cache.ts", "fetch", "modules/earful/tests/models/models.json"], { cwd: repoRoot, stdio: "inherit" });
  if (fetched.status !== 0) {
    console.error("perf-run: the models could not be fetched");
    process.exit(1);
  }
  const models = join(cache, cacheFolder);
  const missing = missingModels(models);
  if (missing.length) {
    console.error(`perf-run: ${missing.join(", ")} missing from ${models}`);
    process.exit(1);
  }
  // The GPU metrics, only where there is a GPU: the Vulkan engine worker is built for them alone, and its own probe
  // (started confined, a GPU the service would load onto) decides, so a render node without a usable GPU skips them.
  let gpu = false;
  if (hasRenderNode()) {
    const built = spawnSync("just", ["earful-vulkan-worker-build"], { cwd: repoRoot, stdio: "inherit" });
    if (built.status !== 0) {
      console.error("perf-run: the Vulkan engine worker could not be built");
      process.exit(1);
    }
    const answer = join(outDir, "gpu-probe.txt");
    writeFileSync(answer, "");
    spawnSync("cargo", [...perfTest, "--exact", "worker::gpu_probe"], {
      cwd: repoRoot,
      stdio: "inherit",
      env: { ...process.env, EARFUL_PERF_GPU_PROBE: answer },
    });
    const probe = gpuProbe(readFileSync(answer, "utf8"));
    gpu = probe.gpu;
    console.log(probe.gpu ? `perf-run: measuring the GPU metrics on ${probe.why}` : `perf-run: the GPU metrics are not measured: ${probe.why}`);
  } else {
    console.log("perf-run: no GPU render node in /dev/dri; the GPU metrics are not measured");
  }
  const have = measured(gpu);
  const texts: string[] = [];
  for (let i = 1; i <= count; i++) {
    const out = join(outDir, `run-${i}.jsonl`);
    writeFileSync(out, "");
    console.log(`perf-run: run ${i} of ${count}`);
    const r = spawnSync(
      "cargo",
      perfTest,
      { cwd: repoRoot, stdio: "inherit", env: { ...process.env, EARFUL_PERF: "1", EARFUL_PERF_OUT: out, EARFUL_PERF_MODELS: models, EARFUL_PERF_GPU: gpu ? "1" : "0" } },
    );
    if (r.status !== 0) {
      console.error(`perf-run: run ${i} failed`);
      process.exit(1);
    }
    texts.push(readFileSync(out, "utf8"));
  }
  const { problems, samples } = checkRuns(texts, readMetrics(), have);
  for (const p of problems) console.error(`perf-run: ${p}`);
  if (problems.length) process.exit(1);
  const sorted = Object.fromEntries(Object.entries(samples).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(join(outDir, "runs.json"), `${JSON.stringify({ runs: count, samples: sorted }, null, 2)}\n`);
  writeNight(nightFrom({ runs: count, samples: sorted }, { ...about, commit, night }, readMetrics()));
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
