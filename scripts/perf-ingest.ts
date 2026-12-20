// What perf-ingest.yml accepts from a machine (nightly-performance design 10a, task 3.4). Checked in this order, and
// a refusal is named only by its enum value, never by the payload's text:
// - `actor`: the dispatch was not triggered by the repository's owner;
// - `ref`: it was not dispatched on main;
// - `signature`: `ssh-keygen -Y verify` against scripts/perf/allowed_signers, for the machine id given, fails;
// - `schema`: the night does not match scripts/perf/night.schema.json, names a metric not in metrics.json or a value
//   over its bound, or is from another machine than the one that signed it or one not in machines.json;
// - `commit-not-on-main`, `commit-not-passed`: its commit (or its re-run's base) is not an ancestor of main, or has
//   no successful `required` check run.
// An accepted night is stored with each metric's median, taken here from the runs sent.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "./lib/repo.ts";
import { ghCli, outDir, readMetrics } from "./perf.ts";
import type { Metric, NightFile } from "./perf.ts";
import { readMachines } from "./perf-report.ts";

export type Refusal = "actor" | "ref" | "signature" | "schema" | "commit-not-on-main" | "commit-not-passed";

export interface IngestContext {
  /** Who triggered the dispatch, and who must have. */
  actor: string;
  owner: string;
  ref: string;
  allowedSigners: string;
  /** The machine ids of machines.json. */
  machines: string[];
  metrics: Metric[];
  onMain: (commit: string) => boolean;
  passed: (commit: string) => boolean;
}

/** The signature namespace of design 10. */
export const namespace = "herdr-voice-perf";
/** Inputs larger than this are refused unread; a night is a few KB. */
const maxNight = 60_000;
const maxSignature = 4_000;

export const schemaFile = join(repoRoot, "scripts/perf/night.schema.json");

type Schema = Record<string, unknown>;
const supported = new Set([
  "$schema",
  "description",
  "$defs",
  "$ref",
  "type",
  "const",
  "enum",
  "pattern",
  "maxLength",
  "minimum",
  "maximum",
  "required",
  "properties",
  "additionalProperties",
  "propertyNames",
  "items",
  "minItems",
  "maxItems",
]);

/**
 * Whether `value` matches `schema`: the subset of JSON Schema that night.schema.json uses. Any other keyword throws,
 * so the schema can never seem to say more than is checked. Numbers must be finite.
 */
export function validate(schema: Schema, value: unknown, root: Schema = schema): boolean {
  for (const k of Object.keys(schema)) if (!supported.has(k)) throw new Error(`validate: the schema keyword ${k} is not implemented`);
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.match(/^#\/\$defs\/([A-Za-z0-9_]+)$/)?.[1];
    const target = name ? (root.$defs as Record<string, Schema> | undefined)?.[name] : undefined;
    if (!target) throw new Error(`validate: ${schema.$ref} is not a local definition`);
    return validate(target, value, root);
  }
  const type = schema.type;
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "object" && !isObject) return false;
  if (type === "array" && !Array.isArray(value)) return false;
  if (type === "string" && typeof value !== "string") return false;
  if (type === "boolean" && typeof value !== "boolean") return false;
  if (type === "number" && (typeof value !== "number" || !Number.isFinite(value))) return false;
  if ("const" in schema && value !== schema.const) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (typeof value === "string") {
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) return false;
    if (typeof schema.maxLength === "number" && [...value].length > schema.maxLength) return false;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.items && !value.every((v) => validate(schema.items as Schema, v, root))) return false;
  }
  if (isObject) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    if (Array.isArray(schema.required) && !schema.required.every((k) => k in obj)) return false;
    for (const [k, v] of Object.entries(obj)) {
      if (schema.propertyNames && !validate(schema.propertyNames as Schema, k, root)) return false;
      if (k in props) {
        if (!validate(props[k], v, root)) return false;
      } else if (schema.additionalProperties === false) return false;
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object" && !validate(schema.additionalProperties as Schema, v, root)) return false;
    }
  }
  return true;
}

/** Whether `signature` is `machine`'s, by its key in `allowedSigners`, over exactly `payload`. */
export function verifySignature(payload: string, signature: string, machine: string, allowedSigners: string): boolean {
  if (!signature.trim()) return false;
  const dir = mkdtempSync(join(tmpdir(), "perf-sig-"));
  try {
    const sig = join(dir, "night.sig");
    writeFileSync(sig, signature);
    const r = spawnSync("ssh-keygen", ["-Y", "verify", "-f", allowedSigners, "-I", machine, "-n", namespace, "-s", sig], { input: payload, encoding: "utf8" });
    return r.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Sent {
  schema: 1;
  machine: string;
  commit: string;
  night: string;
  valid: boolean;
  reason?: string;
  cpu_model?: string;
  image?: string;
  token_expires?: string;
  metrics: Record<string, { runs: number[] }>;
  rerun?: { base_commit: string; base: Record<string, { runs: number[] }>; head: Record<string, { runs: number[] }> };
}

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

const medians = (m: Record<string, { runs: number[] }>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, median(v.runs)]));

/** Whether every metric is in metrics.json and every run within its bound. */
function knownMetrics(m: Record<string, { runs: number[] }>, metrics: Metric[]): boolean {
  return Object.entries(m).every(([name, { runs }]) => {
    const metric = metrics.find((x) => x.name === name);
    return metric !== undefined && runs.every((v) => v <= metric.max);
  });
}

/** A night from a machine: accepted as the night to store, or refused with its reason. */
export function ingest(input: { night: string; signature: string; machine: string }, ctx: IngestContext): { night: NightFile } | { refused: Refusal } {
  if (ctx.actor !== ctx.owner) return { refused: "actor" };
  if (ctx.ref !== "refs/heads/main") return { refused: "ref" };
  if (input.night.length > maxNight || input.signature.length > maxSignature || !/^owner-[a-z0-9-]{1,32}$/.test(input.machine)) return { refused: "schema" };
  if (!verifySignature(input.night, input.signature, input.machine, ctx.allowedSigners)) return { refused: "signature" };
  let sent: Sent;
  try {
    sent = JSON.parse(input.night) as Sent;
  } catch {
    return { refused: "schema" };
  }
  const schema = JSON.parse(readFileSync(schemaFile, "utf8")) as Schema;
  if (!validate(schema, sent)) return { refused: "schema" };
  if (sent.machine !== input.machine || !ctx.machines.includes(sent.machine)) return { refused: "schema" };
  if (Number.isNaN(Date.parse(`${sent.night}T00:00:00Z`)) || new Date(`${sent.night}T00:00:00Z`).toISOString().slice(0, 10) !== sent.night) return { refused: "schema" };
  if (!knownMetrics(sent.metrics, ctx.metrics) || (sent.rerun && (!knownMetrics(sent.rerun.base, ctx.metrics) || !knownMetrics(sent.rerun.head, ctx.metrics)))) return { refused: "schema" };
  const commits = [sent.commit, ...(sent.rerun ? [sent.rerun.base_commit] : [])];
  if (!commits.every(ctx.onMain)) return { refused: "commit-not-on-main" };
  if (!commits.every(ctx.passed)) return { refused: "commit-not-passed" };
  const night: NightFile = {
    schema: 1,
    source: sent.machine,
    ...(sent.cpu_model !== undefined ? { cpu_model: sent.cpu_model } : {}),
    ...(sent.image !== undefined ? { image: sent.image } : {}),
    commit: sent.commit,
    night: sent.night,
    valid: sent.valid,
    ...(sent.reason !== undefined ? { reason: sent.reason } : {}),
    metrics: medians(sent.metrics),
    runs: Object.fromEntries(Object.entries(sent.metrics).map(([k, v]) => [k, v.runs])),
    ...(sent.rerun ? { rerun: { base: medians(sent.rerun.base), head: medians(sent.rerun.head) } } : {}),
  };
  return { night };
}

/** Whether `commit` is main or an ancestor of it (the compare API, `contents: read`). */
function onMain(repo: string, commit: string): boolean {
  const status = (JSON.parse(ghCli(["api", `repos/${repo}/compare/${commit}...main`])) as { status?: string }).status;
  return status === "ahead" || status === "identical";
}

/** Whether `commit` has a successful `required` check run (`checks: read`). */
function passed(repo: string, commit: string): boolean {
  const runs = JSON.parse(ghCli(["api", `repos/${repo}/commits/${commit}/check-runs?check_name=required&per_page=100`])) as { check_runs: { conclusion: string | null }[] };
  return runs.check_runs.some((r) => r.conclusion === "success");
}

/**
 * `verify`, in perf-ingest.yml's ingest job: the inputs from the environment (never from the command line), the
 * result in .dev/perf: `night.json` when accepted, `refused.json` with the machine (when listed) and the reason
 * otherwise. Only the reason is printed.
 */
function verify(): void {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !env.GITHUB_REPOSITORY_OWNER || !env.GITHUB_REF || !env.GITHUB_TRIGGERING_ACTOR) throw new Error("perf-ingest: the GitHub Actions variables are not set; this runs in GitHub Actions");
  const machines = readMachines().map((m) => m.id);
  const input = { night: env.EARFUL_PERF_NIGHT ?? "", signature: env.EARFUL_PERF_SIGNATURE ?? "", machine: env.EARFUL_PERF_MACHINE ?? "" };
  const result = ingest(input, {
    actor: env.GITHUB_TRIGGERING_ACTOR,
    owner: env.GITHUB_REPOSITORY_OWNER,
    ref: env.GITHUB_REF,
    allowedSigners: join(repoRoot, "scripts/perf/allowed_signers"),
    machines,
    metrics: readMetrics(),
    onMain: (c) => onMain(repo, c),
    passed: (c) => passed(repo, c),
  });
  mkdirSync(outDir, { recursive: true });
  if ("night" in result) {
    writeFileSync(join(outDir, "night.json"), `${JSON.stringify(result.night, null, 2)}\n`);
    console.log("perf-ingest: accepted");
  } else {
    const machine = machines.includes(input.machine) ? input.machine : null;
    writeFileSync(join(outDir, "refused.json"), `${JSON.stringify({ machine, reason: result.refused })}\n`);
    console.log(`perf-ingest: refused: ${result.refused}`);
  }
}

if (import.meta.main) {
  if (process.argv.slice(2).join(" ") !== "verify") {
    console.error("usage: node scripts/perf-ingest.ts verify");
    process.exit(2);
  }
  verify();
}
