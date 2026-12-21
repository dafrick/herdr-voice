// The nightly performance report and its issues (nightly-performance design 9, 12; task 3.3):
// - `report github`: compares tonight's GitHub night with its window, writes the summary, and puts the GitHub numbers
//   into open `perf-regression` issues. GitHub never opens, comments on or closes one.
// - `reportGate`: the same for the owner's machine (called by perf-ingest.yml, task 3.4), which opens one issue per
//   confirmed metric, edits its body while the regression lasts, and closes it with one comment on recovery.
// - `reportMissing`: the one missing-run issue, assigned to the owner.
// - `watch`: every morning, the missing-run issue for a machine whose night had no ingest run at all.
// Issue bodies are rendered only from validated numbers, metric names, dates, enums and commits (design 10a).
//
//   node scripts/perf-report.ts report github|machine
//   node scripts/perf-report.ts watch
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closedBy, closeIssue, commentIssue, createIssue, editIssue, ensureLabel, listIssues, viewIssue } from "./ci-issue.ts";
import type { Gh } from "./ci-issue.ts";
import { repoRoot } from "./lib/repo.ts";
import {
  asNight,
  assess,
  formatBudget,
  formatChange,
  formatValue,
  ghCli,
  githubWindow,
  outDir,
  readMetrics,
  readReferenceBlock,
  referenceBlock,
  summary,
} from "./perf.ts";
import type { Assessment, FrozenReference, Metric, MetricState, Night, NightFile } from "./perf.ts";

const regressionLabel = "perf-regression";
const missingLabel = "perf-missing";
const missingTitle = "Nightly performance run missing";
const noisyLabel = "perf-noisy";
const noisyTitle = (metric: string, source: string) => `Performance: \`${metric}\` too noisy to compare on ${source}`;
/** Valid nights in a row a metric may be noisy before it counts as a gate problem: it is not compared meanwhile. */
const noisyNights = 3;
/** The login GitHub Actions' token acts as: an issue it closed was a recovery, not a person accepting numbers. */
const bot = "github-actions[bot]";

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isCommit = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const isGateSource = (v: string) => /^owner-[a-z0-9-]{1,32}$/.test(v);

// ---- Regression issues ----------------------------------------------------------------------------------------

const titleOf = (metric: string) => `Performance: \`${metric}\` regressed`;

/** The metric an issue is about, from its title, when the title is exactly the workflow's for a known metric. */
function metricOf(title: string, metrics: Metric[]): string | undefined {
  const name = title.match(/^Performance: `([a-z0-9_.]+)` regressed$/)?.[1];
  return metrics.some((m) => m.name === name) ? name : undefined;
}

/** The GitHub numbers kept in an issue: a marker holding them as JSON, then the line rendered from them. */
interface GithubNumbers {
  night: string;
  tonight: number;
  reference: number | null;
}

const githubMarker = /^<!-- perf-github (\{[^\n]*\}) -->$/m;

function githubLine(g: GithubNumbers, metric: Metric): string {
  const reference =
    g.reference === null ? "no reference yet" : `reference ${formatValue(g.reference, metric)}${g.reference > 0 ? ` (${formatChange(g.tonight / g.reference - 1)})` : ""}`;
  return `<!-- perf-github ${JSON.stringify(g)} -->\nGitHub runner, ${g.night}: ${formatValue(g.tonight, metric)}, ${reference}.`;
}

/** The GitHub numbers of a body, only when its marker holds exactly a date and numbers. */
function readGithub(body: string): GithubNumbers | undefined {
  const m = body.replace(/\r\n/g, "\n").match(githubMarker);
  if (!m) return undefined;
  try {
    const g = JSON.parse(m[1]) as Partial<GithubNumbers>;
    const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
    if (Object.keys(g).length !== 3 || !isDay(g.night) || !num(g.tonight) || !(g.reference === null || num(g.reference))) return undefined;
    return g as GithubNumbers;
  } catch {
    return undefined;
  }
}

/** The body of a regression issue: the owner's part, the frozen block, and the GitHub numbers if any. */
function regressionBody(repo: string, metric: Metric, source: string, a: Assessment, frozen: FrozenReference, nights: Night[], github: GithubNumbers | undefined): string {
  const tonight = nights.at(-1)!;
  const since = nights.filter((n) => n.source === tonight.source && n.cpu_model === tonight.cpu_model && n.valid && n.night >= frozen.began && n.metrics[metric.name] !== undefined);
  const lines = [
    `**\`${metric.name}\` regressed on ${source}** since ${frozen.began}.`,
    "",
    "| night | value |",
    "|---|---|",
    ...since.map((n) => `| ${n.night} | ${formatValue(n.metrics[metric.name], metric)} |`),
    "",
  ];
  if (frozen.reference === null) {
    lines.push(
      `No reference: it was confirmed on its budget (${formatBudget(metric)}) alone. Closing this issue does not accept a broken budget; only a pull request that changes the budget does.`,
    );
  } else {
    const range = frozen.nights.length ? `, the median of ${frozen.nights.length} nights from ${frozen.nights[0]} to ${frozen.nights.at(-1)}` : "";
    lines.push(`Reference: ${formatValue(frozen.reference, metric)}${range}. Budget: ${formatBudget(metric)}.`);
  }
  if (a.tonight !== undefined) lines.push(`Tonight (${tonight.night}): ${formatValue(a.tonight, metric)}${a.change === undefined ? "" : `, ${formatChange(a.change)}`}.`);
  const base = tonight.rerun?.base[metric.name];
  const head = tonight.rerun?.head[metric.name];
  if (base !== undefined && head !== undefined) lines.push(`Re-run tonight: the last good commit ${formatValue(base, metric)}, tonight's ${formatValue(head, metric)}.`);
  if (isCommit(a.goodCommit) && isCommit(a.badCommit)) lines.push(`Commits from the last good night to the first slow one: https://github.com/${repo}/compare/${a.goodCommit}...${a.badCommit}`);
  lines.push(
    "",
    "To reproduce, run `just perf-run` at those commits. Close this issue to accept the new numbers against the reference; a broken budget comes back two nights later.",
    "",
    referenceBlock(frozen),
  );
  if (github) lines.push("", githubLine(github, metric));
  return `${lines.join("\n")}\n`;
}

/** The open regression issue of each metric (the oldest, if a person opened a second), and the date of the last close by a person. */
function regressionIssues(gh: Gh, repo: string, metrics: Metric[]) {
  const open = new Map<string, { number: number; body: string }>();
  for (const i of listIssues(gh, regressionLabel, "open").sort((a, b) => a.number - b.number)) {
    const metric = metricOf(i.title, metrics);
    if (metric && !open.has(metric)) open.set(metric, { number: i.number, body: i.body });
  }
  const closedIssues = () => listIssues(gh, regressionLabel, "closed").sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  let closed: ReturnType<typeof closedIssues> | undefined;
  const since = (metric: string): string | undefined => {
    closed ??= closedIssues();
    for (const i of closed) {
      if (metricOf(i.title, metrics) !== metric || !i.closedAt) continue;
      if (closedBy(gh, repo, i.number) !== bot) return i.closedAt.slice(0, 10);
    }
    return undefined;
  };
  return { open, since };
}

const unreadableMarker = "<!-- perf-reference-unreadable -->";

/** Whether a comment holding `marker` was written by the workflow's bot or the owner: anyone can comment on a public issue. */
function marked(comments: { author: string; body: string }[], marker: string, owner: string | undefined): boolean {
  return comments.some((c) => (c.author === bot || (owner !== undefined && c.author === owner)) && c.body.includes(marker));
}

/**
 * The owner's machine's report (design 8, 9): each metric of tonight, the last of `nights`, assessed against the
 * open issue's frozen reference or the history; a confirmed one opens its issue, an open one has its body edited,
 * a recovered one is closed with one comment. Returns the assessments, for the summary.
 */
export function reportGate(gh: Gh, repo: string, metrics: Metric[], nights: Night[], owner?: string): Assessment[] {
  const tonight = [...nights].sort((a, b) => a.night.localeCompare(b.night)).at(-1);
  if (!tonight) return [];
  if (!isGateSource(tonight.source)) throw new Error(`perf: ${tonight.source} is not a gate's source`);
  const { open, since } = regressionIssues(gh, repo, metrics);
  const out: Assessment[] = [];
  for (const metric of metrics) {
    if (metric.kind === "calibration" || tonight.metrics[metric.name] === undefined) continue;
    const issue = open.get(metric.name);
    const block = issue ? readReferenceBlock(issue.body, metric.name) : "missing";
    const state: MetricState = { since: since(metric.name) };
    if (typeof block === "object") state.frozen = block.reference;
    const a = assess(metric, nights, state);
    out.push(a);
    if (!issue) {
      if (a.status !== "confirmed") continue;
      ensureLabel(gh, regressionLabel, "A confirmed performance regression (nightly-performance)", "D93F0B");
      const frozen = { metric: metric.name, reference: a.reference ?? null, nights: a.reference === undefined ? [] : (a.nights ?? []), began: a.began ?? tonight.night };
      createIssue(gh, { title: titleOf(metric.name), label: regressionLabel, body: regressionBody(repo, metric, tonight.source, a, frozen, nights, undefined) });
      continue;
    }
    let frozen: FrozenReference;
    if (typeof block === "object") frozen = block;
    else {
      // The block was edited or lost: say so once, and write it again from the nights.
      if (!marked(viewIssue(gh, issue.number).comments, unreadableMarker, owner)) {
        commentIssue(gh, issue.number, `The reference block in this issue could not be read (${block}), so it is written again with no reference: only the budget, and a person closing this issue, decide from here.\n\n${unreadableMarker}`);
      }
      // Never a fresh reference: once the nights before the step up are gone, it would be the slow numbers.
      frozen = { metric: metric.name, reference: null, nights: [], began: a.began ?? tonight.night };
    }
    // An issue whose block was lost has no reference to recover to: only a person closes it.
    const lost = frozen.reference === null && (typeof block !== "object" || marked(viewIssue(gh, issue.number).comments, unreadableMarker, undefined));
    if (a.status === "recovered" && !lost) {
      closeIssue(gh, issue.number, `Recovered: ${tonight.source}'s last two valid nights, up to ${tonight.night}, are within tolerance of the reference and within the budget.`);
    } else if (tonight.valid) {
      const body = regressionBody(repo, metric, tonight.source, a, frozen, nights, readGithub(issue.body));
      if (body !== issue.body) editIssue(gh, issue.number, body);
    }
  }
  reportNoisy(gh, metrics, nights, tonight.source, owner);
  return out;
}

/**
 * A metric left out as noisy (design 11) on `source`'s last three valid nights is never compared there, so it is a
 * gate problem: one `perf-noisy` issue per metric and source, with the fixed reason and the metric's name only,
 * closed by that source's next valid night that measured it. Nights are counted per source: another source's
 * nights neither add to the streak nor reset it. A name not in metrics.json never reaches an issue.
 */
export function reportNoisy(gh: Gh, metrics: Metric[], nights: Night[], source: string, owner: string | undefined): void {
  if (!/^(github|owner-[a-z0-9-]{1,32})$/.test(source)) throw new Error("perf: a noisy metric needs a source");
  const valid = nights.filter((n) => n.valid && n.source === source).sort((a, b) => a.night.localeCompare(b.night));
  const tonight = valid.at(-1);
  if (!tonight) return;
  const open = new Map<string, number>();
  for (const i of listIssues(gh, noisyLabel, "open")) {
    const m = metrics.find((x) => noisyTitle(x.name, source) === i.title);
    if (m && !open.has(m.name)) open.set(m.name, i.number);
  }
  for (const metric of metrics) {
    const last = valid.slice(-noisyNights);
    const noisy = last.length === noisyNights && last.every((n) => n.noisy?.includes(metric.name) === true);
    const issue = open.get(metric.name);
    if (noisy && issue === undefined) {
      ensureLabel(gh, noisyLabel, "A metric too noisy to compare for three nights (nightly-performance)", "FBCA04");
      const body = `\`${metric.name}\` was left out of ${source}'s last three valid nights, up to ${tonight.night}: noisy.\n\nIt is not compared while it is noisy, so releases are refused while this issue is open. The next valid night from ${source} that measures it closes this issue.\n`;
      createIssue(gh, { title: noisyTitle(metric.name, source), label: noisyLabel, body, ...(owner ? { assignee: owner } : {}) });
    } else if (issue !== undefined && tonight.metrics[metric.name] !== undefined) {
      closeIssue(gh, issue, `\`${metric.name}\` is clean again on ${source} on ${tonight.night}; closing.`);
    }
  }
}

/** GitHub's report: tonight's GitHub numbers into each open regression issue; nothing opens or closes. */
export function reportGithub(gh: Gh, repo: string, metrics: Metric[], nights: Night[], ref: string | undefined): Assessment[] {
  const tonight = [...nights].sort((a, b) => a.night.localeCompare(b.night)).at(-1);
  if (!tonight) return [];
  const { open } = regressionIssues(gh, repo, metrics);
  const out: Assessment[] = [];
  for (const metric of metrics) {
    if (tonight.metrics[metric.name] === undefined) continue;
    const a = assess(metric, nights, {});
    out.push(a);
    const issue = open.get(metric.name);
    // Only main's night: a run started by hand on a branch writes nothing.
    if (!issue || a.tonight === undefined || !tonight.valid || ref !== "refs/heads/main") continue;
    const line = githubLine({ night: tonight.night, tonight: a.tonight, reference: a.reference ?? null }, metric);
    const body = issue.body.replace(/\r\n/g, "\n");
    const lineAt = body.search(githubMarker);
    const next = lineAt >= 0 ? `${body.slice(0, lineAt)}${line}\n` : `${body.trimEnd()}\n\n${line}\n`;
    if (next !== issue.body) editIssue(gh, issue.number, next);
  }
  return out;
}

// ---- The missing-run issue ------------------------------------------------------------------------------------

export type BusyReason = "busy-load" | "busy-pressure" | "busy-cpu" | "throttled" | "calibration";
export type RefusedCheck = "signature" | "actor" | "ref" | "schema" | "stale" | "duplicate" | "commit-not-on-main" | "commit-not-passed";
export type Outcome = { valid: true } | { reason: "no-run" | "run-failed" | BusyReason } | { reason: "refused"; check: RefusedCheck };

const busy = new Set<string>(["busy-load", "busy-pressure", "busy-cpu", "throttled", "calibration"]);
const refusedChecks = new Set<string>(["signature", "actor", "ref", "schema", "stale", "duplicate", "commit-not-on-main", "commit-not-passed"]);

function why(o: Exclude<Outcome, { valid: true }>): string {
  if (o.reason === "no-run") return "no run arrived";
  if (o.reason === "run-failed") return "the run failed";
  if (o.reason === "refused" && refusedChecks.has(o.check)) return `the payload was refused (${o.check})`;
  if (busy.has(o.reason)) return `the machine was busy (${o.reason})`;
  throw new Error(`perf: unknown missed-night reason`);
}

/**
 * The missing-run issue (design 9): one at most, assigned to `owner`. A missed night opens it, or adds one comment
 * per further night (once per machine and night, so a repeated report adds nothing); a valid night closes it with
 * one comment.
 */
export function reportMissing(gh: Gh, owner: string, machine: string, night: string, outcome: Outcome): void {
  if (!isGateSource(machine) || !isDay(night)) throw new Error("perf: a missed night needs a machine id and a date");
  const open = listIssues(gh, missingLabel, "open").sort((a, b) => a.number - b.number)[0];
  if ("valid" in outcome) {
    if (open) closeIssue(gh, open.number, `A valid night from ${machine} on ${night}; closing.`);
    return;
  }
  const marker = `<!-- perf-missing ${machine} ${night} -->`;
  const line = `No valid performance night from ${machine} on ${night}: ${why(outcome)}.`;
  if (open) {
    const seen = viewIssue(gh, open.number);
    if (!seen.body.includes(marker) && !marked(seen.comments, marker, owner)) commentIssue(gh, open.number, `${line}\n\n${marker}`);
    return;
  }
  ensureLabel(gh, missingLabel, "No valid nightly performance night (nightly-performance)", "FBCA04");
  const body = `${line}\n\nReleases warn after one or two missed nights in a row, and are refused from the third. The next valid night closes this issue.\n\n${marker}\n`;
  createIssue(gh, { title: missingTitle, label: missingLabel, body, assignee: owner });
}

/**
 * An owner's night as perf-ingest.yml stored it, the last of `nights`: compared on the gate (a valid night), and
 * reported to the missing-run issue: an invalid night names its reason, a valid or `skipped-unchanged` one closes it.
 */
export function reportOwnerNight(gh: Gh, repo: string, owner: string, metrics: Metric[], nights: Night[]): Assessment[] {
  const tonight = [...nights].sort((a, b) => a.night.localeCompare(b.night)).at(-1);
  if (!tonight) return [];
  const assessments = tonight.valid ? reportGate(gh, repo, metrics, nights, owner) : [];
  if (tonight.valid || tonight.reason === "skipped-unchanged") reportMissing(gh, owner, tonight.source, tonight.night, { valid: true });
  else {
    const reason = tonight.reason;
    if (reason === "run-failed" || (reason !== undefined && busy.has(reason))) reportMissing(gh, owner, tonight.source, tonight.night, { reason: reason as BusyReason | "run-failed" });
    else throw new Error(`perf: an invalid night needs a known reason`);
  }
  return assessments;
}

// ---- The morning watch ----------------------------------------------------------------------------------------

/**
 * A machine of `scripts/perf/machines.json`: its id, its night window in UTC (`HH:MM-HH:MM`, across midnight when
 * the end is earlier), and `since`, its first valid night. A night is dated by the UTC day its window starts.
 */
export interface Machine {
  id: string;
  window_utc: string;
  since?: string;
}

const machinesFile = join(repoRoot, "scripts/perf/machines.json");
const windowPattern = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

export function readMachines(file = machinesFile): Machine[] {
  const { machines } = JSON.parse(readFileSync(file, "utf8")) as { machines: Machine[] };
  for (const m of machines) {
    const extra = Object.keys(m).filter((k) => !["id", "window_utc", "since"].includes(k));
    if (extra.length) throw new Error(`${file}: ${String(m.id)} has unknown keys: ${extra.join(", ")}`);
    if (!isGateSource(m.id)) throw new Error(`${file}: id ${JSON.stringify(m.id)} is not owner-<id>`);
    const w = typeof m.window_utc === "string" ? m.window_utc.match(windowPattern) : null;
    if (!w || `${w[1]}:${w[2]}` === `${w[3]}:${w[4]}`) throw new Error(`${file}: ${m.id}'s window_utc must be HH:MM-HH:MM, start and end different`);
    if (m.since !== undefined && !isDay(m.since)) throw new Error(`${file}: ${m.id}'s since must be a date`);
  }
  return machines;
}

const dayMs = 86_400_000;

/** The window's start and end, as offsets from the UTC midnight of the day it starts. */
export function windowOffsets(machine: Machine): { start: number; end: number } {
  const [, sh, sm, eh, em] = machine.window_utc.match(windowPattern)!.map(Number);
  const start = (sh * 60 + sm) * 60_000;
  let end = (eh * 60 + em) * 60_000;
  if (end <= start) end += dayMs;
  return { start, end };
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * The one date rule (design 12): the night of `t` is the UTC day of the latest window start at or before `t`. A
 * night job dates its night by when it started; the watch, by the window it looks at.
 */
export function nightOf(machine: Machine, t: Date): string {
  const { start } = windowOffsets(machine);
  const midnight = Date.parse(`${utcDay(t.getTime())}T00:00:00Z`);
  return utcDay(midnight + start <= t.getTime() ? midnight : midnight - dayMs);
}

/** The machine's last night whose window has ended by `now`: its date (by the rule of `nightOf`) and when it started. */
export function lastNight(machine: Machine, now: Date): { night: string; start: Date } {
  const { start, end } = windowOffsets(machine);
  const today = Date.parse(`${utcDay(now.getTime())}T00:00:00Z`);
  for (let day = today; ; day -= dayMs) {
    if (day + end <= now.getTime()) return { night: utcDay(day), start: new Date(day + start) };
  }
}

/**
 * The morning check (design 9, 12): for each machine that has started, whether its last night had an ingest run at
 * all. A run whose `night` artifact is that machine's night counts; so does a run with no night, a refused or
 * failed one, which `perf-ingest.yml` reported itself. With none, the missing-run issue says no run arrived.
 */
export function watch(gh: Gh, repo: string, owner: string, machines: Machine[], now: Date, dir: string): void {
  for (const machine of machines) {
    const { night, start } = lastNight(machine, now);
    if (!machine.since || night < machine.since) continue;
    let runs: { id: number; head_branch: string; event: string; created_at: string }[];
    try {
      const since = encodeURIComponent(`>=${start.toISOString()}`);
      runs = (JSON.parse(gh(["api", `repos/${repo}/actions/workflows/perf-ingest.yml/runs?branch=main&created=${since}&per_page=100`])) as { workflow_runs: typeof runs }).workflow_runs;
    } catch (e) {
      // Before perf-ingest.yml exists, there is no run at all.
      if (!/HTTP 404/.test(String(e))) throw e;
      runs = [];
    }
    const handled = runs.some((run) => {
      if (run.head_branch !== "main" || run.event !== "workflow_dispatch" || Date.parse(run.created_at) < start.getTime()) return false;
      const artifacts = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${run.id}/artifacts`])) as { artifacts: { name: string; expired: boolean }[] };
      if (!artifacts.artifacts.some((a) => a.name === "night" && !a.expired)) return true;
      const into = join(dir, String(run.id));
      mkdirSync(into, { recursive: true });
      gh(["run", "download", String(run.id), "-R", repo, "-n", "night", "-D", into]);
      try {
        const n = asNight(JSON.parse(readFileSync(join(into, "night.json"), "utf8")));
        return n?.source === machine.id && n.night === night;
      } catch {
        return false;
      }
    });
    if (!handled) reportMissing(gh, owner, machine.id, night, { reason: "no-run" });
  }
}

// ---- The command ----------------------------------------------------------------------------------------------

function github(): { repo: string; owner: string } {
  const { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_OWNER: owner, GH_TOKEN: token } = process.env;
  if (!repo || !owner || !token) throw new Error("perf-report: GITHUB_REPOSITORY, GITHUB_REPOSITORY_OWNER and GH_TOKEN are needed; this runs in GitHub Actions");
  return { repo, owner };
}

/**
 * A refused night (`refused.json`), on the missing-run issue: for the machine id the dispatch gave, when it is
 * listed, else for every started machine. The id is not signed, so this is only ever a report, never a night.
 */
export function reportRefused(gh: Gh, owner: string, machines: Machine[], refused: { machine: string | null; reason: string }, now: Date): void {
  if (!refusedChecks.has(refused.reason)) throw new Error("perf: a refusal holds no known reason");
  // A replay (an old or already stored night sent again) is not a missed night: tonight's own night, or the watch,
  // reports the night.
  if (refused.reason === "stale" || refused.reason === "duplicate") return;
  for (const m of machines.filter((x) => x.since && (refused.machine === null || x.id === refused.machine))) {
    reportMissing(gh, owner, m.id, nightOf(m, now), { reason: "refused", check: refused.reason as RefusedCheck });
  }
}

/** The machine a stored night is from: it must be a listed one. */
export function machineOf(night: Night, machines: Machine[]): string {
  if (!machines.some((m) => m.id === night.source)) throw new Error("perf: the night is not a listed machine's");
  return night.source;
}

/** A warning when the machine's token expires within 14 days (design 10a), or has expired. */
export function tokenWarning(expires: string | undefined, now: Date): string | undefined {
  const date = expires?.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
  if (!date) return undefined;
  const days = Math.floor((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`)) / 86_400_000);
  if (days > 14) return undefined;
  return days < 0 ? `The machine's token expired on ${date}: renew it.` : `The machine's token expires on ${date}, in ${days} days: renew it.`;
}

/**
 * `report github|machine`: tonight's night (`.dev/perf/night.json`) against its window, the summary, and the issues.
 * For GitHub, its numbers in open regression issues; for a machine (the one the stored night names, which must be
 * listed), the gate and the missing-run issue, or, when ingest refused the night (`refused.json`), the missing-run
 * issue naming the check.
 */
function report(which: "github" | "machine"): void {
  const out = process.env.GITHUB_STEP_SUMMARY;
  const write = (text: string) => (out ? appendFileSync(out, text) : process.stdout.write(text));
  const refusedFile = join(outDir, "refused.json");
  let source: string = which;
  if (which === "machine" && existsSync(refusedFile)) {
    const refused = JSON.parse(readFileSync(refusedFile, "utf8")) as { machine: string | null; reason: string };
    reportRefused(ghCli, github().owner, readMachines(), refused, new Date());
    write(`## Nightly performance: a machine\n\nThe night was refused: ${refused.reason}.\n`);
    return;
  }
  const file = join(outDir, "night.json");
  if (!existsSync(file)) throw new Error(`${file} is missing; \`just perf-run\` or \`just perf-ingest-verify\` writes it`);
  const tonight = asNight(JSON.parse(readFileSync(file, "utf8")));
  if (which === "machine" && tonight) source = machineOf(tonight, readMachines());
  if (!tonight || tonight.source !== source) throw new Error(`${file} is not a ${which === "machine" ? "listed machine's" : which} night`);
  const metrics = readMetrics();
  if (source === "github") {
    if (tonight.reason === "skipped-unchanged") {
      write(`## Nightly performance: ${source}\n\nNot measured: the last ${source} night measured the same commit.\n`);
      return;
    }
    const window = githubWindow(tonight);
    const nights = [...(window ?? []), tonight];
    const assessments = window ? reportGithub(ghCli, github().repo, metrics, nights, process.env.GITHUB_REF) : metrics.filter((m) => tonight.metrics[m.name] !== undefined).map((m) => assess(m, nights, {}));
    write(summary(source, tonight.cpu_model, assessments, metrics, tonight));
    return;
  }
  const { repo, owner } = github();
  const window = githubWindow(tonight, "perf-ingest.yml") ?? [];
  const assessments = reportOwnerNight(ghCli, repo, owner, metrics, [...window, tonight]);
  const warning = tokenWarning((tonight as NightFile).token_expires, new Date());
  write(tonight.valid ? summary(source, tonight.cpu_model, assessments, metrics, tonight) : `## Nightly performance: ${source}\n\nNo valid night: ${tonight.reason}.\n`);
  if (warning) write(`\n**${warning}**\n`);
}

if (import.meta.main) {
  const [command, arg, ...rest] = process.argv.slice(2);
  if (command === "report" && (arg === "github" || arg === "machine") && rest.length === 0) report(arg);
  else if (command === "watch" && arg === undefined) {
    const { repo, owner } = github();
    const dir = mkdtempSync(join(tmpdir(), "perf-watch-"));
    try {
      watch(ghCli, repo, owner, readMachines(), new Date(), dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else {
    console.error("usage: node scripts/perf-report.ts report github|machine | watch");
    process.exit(2);
  }
}
