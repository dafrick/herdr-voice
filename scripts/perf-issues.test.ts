// The issues of nightly-performance design 9 (task 3.3), against a fake gh that keeps issues in memory: the
// regression issue per metric, the GitHub numbers in it, the missing-run issue and the morning watch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastNight, machineOf, nightOf, readMachines, reportGate, reportGithub, reportMissing, reportNoisy, reportOwnerNight, reportRefused, tokenWarning, watch } from "./perf-report.ts";
import type { Machine } from "./perf-report.ts";
import { readReferenceBlock } from "./perf.ts";
import type { Metric, Night } from "./perf.ts";

const repo = "o/r";
const bot = "github-actions[bot]";
const time = { name: "exit_ms", unit: "ms", max: 600000, better: "lower", kind: "time", budget: { max: 1000 } } as Metric;
const metrics = [time];

interface Issue {
  number: number;
  title: string;
  labels: string[];
  body: string;
  state: "open" | "closed";
  closedAt?: string;
  closedBy?: string;
  assignees: string[];
  /** The workflow's comments. */
  comments: string[];
  /** Comments by others, with their logins. */
  others?: { author: string; body: string }[];
}

/** A GitHub with issues, and perf-ingest.yml runs with their `night` artifacts. */
class FakeGitHub {
  issues: Issue[] = [];
  calls: string[][] = [];
  runs: { id: number; created: string; night?: Partial<Night> }[] | "no-workflow" = [];

  gh = (args: string[]): string => {
    this.calls.push(args);
    const [a, b] = args;
    const opt = (name: string) => args[args.indexOf(name) + 1];
    const issue = (n: string) => this.issues.find((i) => i.number === Number(n))!;
    if (a === "label" && b === "create") return "";
    if (a === "issue" && b === "list") {
      const found = this.issues.filter((i) => i.labels.includes(opt("--label")) && i.state === opt("--state"));
      return JSON.stringify(found.map((i) => ({ number: i.number, title: i.title, body: i.body, closedAt: i.closedAt ?? null })));
    }
    if (a === "issue" && b === "view") {
      const i = issue(args[2]);
      const comments = [...(i.others ?? []).map((c) => ({ author: { login: c.author }, body: c.body })), ...i.comments.map((body) => ({ author: { login: bot }, body }))];
      return JSON.stringify({ body: i.body, comments });
    }
    if (a === "issue" && b === "create") {
      const n = this.issues.length + 1;
      const assignee = args.includes("--assignee") ? [opt("--assignee")] : [];
      this.issues.push({ number: n, title: opt("--title"), labels: [opt("--label")], body: opt("--body"), state: "open", assignees: assignee, comments: [] });
      return `https://github.com/${repo}/issues/${n}\n`;
    }
    if (a === "issue" && b === "edit") {
      issue(args[2]).body = opt("--body");
      return "";
    }
    if (a === "issue" && b === "comment") {
      issue(args[2]).comments.push(opt("--body"));
      return "";
    }
    if (a === "issue" && b === "close") {
      const i = issue(args[2]);
      i.comments.push(opt("--comment"));
      Object.assign(i, { state: "closed", closedAt: "2026-12-30T05:00:00Z", closedBy: bot });
      return "";
    }
    const single = a === "api" && b.match(/^repos\/o\/r\/issues\/(\d+)$/);
    if (single) return JSON.stringify({ closed_by: { login: issue(single[1]).closedBy } });
    if (a === "api" && b.includes("/workflows/perf-ingest.yml/runs")) {
      if (this.runs === "no-workflow") throw new Error("gh: Not Found (HTTP 404)");
      const since = b.match(/created=%3E%3D([^&]+)/)?.[1];
      const runs = this.runs.filter((r) => !since || r.created >= decodeURIComponent(since));
      return JSON.stringify({ workflow_runs: runs.map((r) => ({ id: r.id, head_branch: "main", event: "workflow_dispatch", created_at: r.created })) });
    }
    const artifacts = a === "api" && b.match(/\/runs\/(\d+)\/artifacts$/);
    if (artifacts && this.runs !== "no-workflow") {
      const r = this.runs.find((x) => x.id === Number(artifacts[1]));
      return JSON.stringify({ artifacts: r?.night ? [{ name: "night", expired: false }] : [] });
    }
    if (a === "run" && b === "download" && this.runs !== "no-workflow") {
      const r = this.runs.find((x) => x.id === Number(args[2]));
      writeFileSync(join(opt("-D"), "night.json"), JSON.stringify({ schema: 1, commit: "c".repeat(40), valid: true, metrics: {}, ...r?.night }));
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };

  writes = () => this.calls.filter(([a, b]) => a === "issue" && ["create", "edit", "comment", "close"].includes(b)).map(([, b, n]) => (b === "create" ? b : `${b} ${n}`));
}

/** Night `n` of December 2026 on owner-1, with `value` for `exit_ms`. */
function night(n: number, value: number, extra: Partial<Night> = {}): Night {
  return {
    source: "owner-1",
    cpu_model: "AMD Ryzen 7 7840U",
    night: `2026-12-${String(n).padStart(2, "0")}`,
    commit: String(n % 10).repeat(40),
    valid: true,
    metrics: { exit_ms: value },
    ...extra,
  };
}
const steady = (count: number, value = 100) => Array.from({ length: count }, (_, i) => night(i + 1, value));

test("a confirmed regression opens one issue with the frozen reference, the nights, the commits and how to reproduce", () => {
  const f = new FakeGitHub();
  const nights = [...steady(10), night(11, 130), night(12, 125)];
  assert.equal(reportGate(f.gh, repo, metrics, nights)[0].status, "confirmed");
  assert.deepEqual(f.writes(), ["create"]);
  const [issue] = f.issues;
  assert.equal(issue.title, "Performance: `exit_ms` regressed");
  assert.deepEqual(issue.labels, ["perf-regression"]);
  const frozen = readReferenceBlock(issue.body, "exit_ms");
  assert.deepEqual(frozen, { metric: "exit_ms", reference: 100, nights: steady(10).map((n) => n.night), began: "2026-12-11" });
  assert.match(issue.body, /^\| 2026-12-11 \| 130 ms \|$/m);
  assert.match(issue.body, /^\| 2026-12-12 \| 125 ms \|$/m);
  assert.match(issue.body, new RegExp(`https://github.com/o/r/compare/${"0".repeat(40)}\\.\\.\\.${"1".repeat(40)}`));
  assert.match(issue.body, /`just perf-run`/);
  // The next night is still slower: the body is edited, no comment, and no second issue.
  reportGate(f.gh, repo, metrics, [...nights, night(13, 128)]);
  assert.deepEqual(f.writes(), ["create", "edit 1"]);
  assert.equal(f.issues.length, 1);
  assert.match(f.issues[0].body, /^\| 2026-12-13 \| 128 ms \|$/m);
  assert.deepEqual(readReferenceBlock(f.issues[0].body, "exit_ms"), frozen);
});

test("a regression recovers with one comment and closes; a suspect night alone opens nothing", () => {
  const f = new FakeGitHub();
  reportGate(f.gh, repo, metrics, [...steady(10), night(11, 130)]);
  assert.deepEqual(f.writes(), []);
  const nights = [...steady(10), night(11, 130), night(12, 125)];
  reportGate(f.gh, repo, metrics, nights);
  reportGate(f.gh, repo, metrics, [...nights, night(13, 101)]);
  reportGate(f.gh, repo, metrics, [...nights, night(13, 101), night(14, 102)]);
  assert.deepEqual(f.writes(), ["create", "edit 1", "close 1"]);
  assert.equal(f.issues[0].comments.length, 1);
  assert.match(f.issues[0].comments[0], /recovered/i);
  // Closed by the workflow, not a person: the reference does not start again.
  reportGate(f.gh, repo, metrics, [...nights, night(13, 101), night(14, 102), night(15, 100)]);
  assert.deepEqual(f.writes(), ["create", "edit 1", "close 1"]);
});

test("after a person closes the issue the reference starts again from that date, so no new issue opens", () => {
  const f = new FakeGitHub();
  const nights = [...steady(10), night(11, 130), night(12, 130)];
  reportGate(f.gh, repo, metrics, nights);
  Object.assign(f.issues[0], { state: "closed", closedAt: "2026-12-12T18:00:00Z", closedBy: "dafrick" });
  const after = [...nights, night(13, 130), night(14, 130)];
  assert.equal(reportGate(f.gh, repo, metrics, after)[0].status, "ok");
  assert.equal(f.issues.length, 1);
});

test("a budget-only regression freezes no reference and says that only a budget change accepts it", () => {
  const f = new FakeGitHub();
  reportGate(f.gh, repo, metrics, [...steady(3), night(4, 1200), night(5, 1300)]);
  assert.equal(f.issues.length, 1);
  assert.equal((readReferenceBlock(f.issues[0].body, "exit_ms") as { reference: null }).reference, null);
  assert.match(f.issues[0].body, /pull request that changes the budget/);
});

test("an unreadable reference block gets one comment, and the issue stays open for a person to close", () => {
  const f = new FakeGitHub();
  const nights = [...steady(10), night(11, 130), night(12, 130)];
  reportGate(f.gh, repo, metrics, nights);
  f.issues[0].body = f.issues[0].body.replace('"reference":100', '"reference":130');
  reportGate(f.gh, repo, metrics, [...nights, night(13, 130)]);
  reportGate(f.gh, repo, metrics, [...nights, night(13, 130), night(14, 130)]);
  assert.equal(f.issues[0].comments.length, 1);
  assert.match(f.issues[0].comments[0], /reference block .* could not be read/);
  assert.equal(f.issues.length, 1);
  assert.equal(f.issues[0].state, "open");
});

test("GitHub's numbers go into the open issue next to the owner's, and survive the owner's next edit", () => {
  const f = new FakeGitHub();
  const nights = [...steady(10), night(11, 130), night(12, 130)];
  reportGate(f.gh, repo, metrics, nights);
  const gh = (n: number, value: number) => ({ ...night(n, value), source: "github", cpu_model: "AMD EPYC 7763" });
  const github = [...Array.from({ length: 10 }, (_, i) => gh(i + 1, 20)), gh(12, 26)];
  reportGithub(f.gh, repo, metrics, github, "refs/heads/main");
  assert.match(f.issues[0].body, /^GitHub runner, 2026-12-12: 26 ms, reference 20 ms \(\+30\.0%\)\.$/m);
  assert.doesNotMatch(f.issues[0].body, /EPYC/);
  reportGate(f.gh, repo, metrics, [...nights, night(13, 130)]);
  assert.match(f.issues[0].body, /^GitHub runner, 2026-12-12: 26 ms, reference 20 ms \(\+30\.0%\)\.$/m);
  // GitHub alone never opens, comments on or closes an issue.
  const g = new FakeGitHub();
  reportGithub(g.gh, repo, metrics, [...github, gh(13, 40), gh(14, 40)], "refs/heads/main");
  assert.deepEqual(g.writes(), []);
});

test("the missing-run issue: opens assigned to the owner, one comment per further night, closed by a valid night", () => {
  const f = new FakeGitHub();
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-20", { reason: "no-run" });
  assert.equal(f.issues.length, 1);
  const [issue] = f.issues;
  assert.equal(issue.title, "Nightly performance run missing");
  assert.deepEqual(issue.labels, ["perf-missing"]);
  assert.deepEqual(issue.assignees, ["dafrick"]);
  assert.match(issue.body, /owner-1 on 2026-12-20: no run arrived/);
  // The same night again (a re-run of the watch) adds nothing.
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-20", { reason: "no-run" });
  assert.deepEqual(f.writes(), ["create"]);
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-21", { reason: "busy-load" });
  assert.match(issue.comments[0], /owner-1 on 2026-12-21: the machine was busy \(busy-load\)/);
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-22", { reason: "refused", check: "signature" });
  assert.match(issue.comments[1], /owner-1 on 2026-12-22: the payload was refused \(signature\)/);
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-23", { reason: "run-failed" });
  assert.match(issue.comments[2], /the run failed/);
  assert.deepEqual(f.writes(), ["create", "comment 1", "comment 1", "comment 1"]);
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-24", { valid: true });
  assert.equal(issue.state, "closed");
  assert.equal(issue.comments.length, 4);
  // A valid night with nothing open does nothing.
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-25", { valid: true });
  assert.equal(f.issues.length, 1);
});

const machine: Machine = { id: "owner-1", window_utc: "02:30-04:00", since: "2026-12-01" };

test("the last night is the last window that has ended, in UTC, dated by the day it starts", () => {
  assert.deepEqual(lastNight(machine, new Date("2026-12-21T08:00:00Z")), { night: "2026-12-21", start: new Date("2026-12-21T02:30:00Z") });
  // Inside the window: the last ended one is yesterday's.
  assert.equal(lastNight(machine, new Date("2026-12-21T03:30:00Z")).night, "2026-12-20");
  // A window across midnight is the night it starts on.
  const late = { ...machine, window_utc: "23:30-01:00" };
  assert.deepEqual(lastNight(late, new Date("2026-12-21T08:00:00Z")), { night: "2026-12-20", start: new Date("2026-12-20T23:30:00Z") });
  assert.equal(lastNight(late, new Date("2026-12-21T00:30:00Z")).night, "2026-12-19");
});

test("the watch opens the missing-run issue only when no ingest run came for the machine's night", () => {
  const now = new Date("2026-12-21T08:00:00Z");
  const dir = mkdtempSync(join(tmpdir(), "perf-watch-"));
  const run = (runs: FakeGitHub["runs"], machines = [machine]) => {
    const f = new FakeGitHub();
    f.runs = runs;
    watch(f.gh, repo, "dafrick", machines, now, dir);
    return f;
  };
  assert.equal(run([]).issues.length, 1);
  assert.equal(run("no-workflow").issues.length, 1);
  // A run from before the window does not count; one of this night for this machine does.
  assert.equal(run([{ id: 1, created: "2026-12-20T03:00:00Z", night: { source: "owner-1", night: "2026-12-20" } }]).issues.length, 1);
  assert.equal(run([{ id: 2, created: "2026-12-21T03:10:00Z", night: { source: "owner-1", night: "2026-12-21" } }]).issues.length, 0);
  // A run without a night (refused or failed) reported itself in ingest.
  assert.equal(run([{ id: 3, created: "2026-12-21T03:10:00Z" }]).issues.length, 0);
  // A machine that has not started yet is not watched.
  assert.equal(run([], [{ ...machine, since: undefined }]).issues.length, 0);
  assert.equal(run([], [{ ...machine, since: "2026-12-22" }]).issues.length, 0);
  rmSync(dir, { recursive: true });
});

test("machines.json is read strictly", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-machines-"));
  const file = join(dir, "machines.json");
  const write = (machines: unknown) => writeFileSync(file, JSON.stringify({ about: "", machines }));
  write([machine]);
  assert.deepEqual(readMachines(file), [machine]);
  write([{ ...machine, id: "Owner 1" }]);
  assert.throws(() => readMachines(file), /id/);
  for (const window_utc of ["3:30-05:00", "02:30-24:00", "02:30", "02:30-02:30"]) {
    write([{ ...machine, window_utc }]);
    assert.throws(() => readMachines(file), /window_utc/, window_utc);
  }
  write([{ ...machine, timezone: "Etc/UTC" }]);
  assert.throws(() => readMachines(file), /timezone/);
  rmSync(dir, { recursive: true });
});

test("a marker counts only in comments by the workflow's bot or the owner, so an outsider cannot silence a report", () => {
  const f = new FakeGitHub();
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-20", { reason: "no-run" });
  // An outsider posts tomorrow's marker in advance.
  f.issues[0].others = [{ author: "stranger", body: "<!-- perf-missing owner-1 2026-12-21 -->" }];
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-21", { reason: "busy-load" });
  assert.equal(f.issues[0].comments.length, 1);
  // The owner's own note with the marker does count.
  f.issues[0].others.push({ author: "dafrick", body: "<!-- perf-missing owner-1 2026-12-22 -->" });
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-22", { reason: "busy-load" });
  assert.equal(f.issues[0].comments.length, 1);

  const g = new FakeGitHub();
  const nights = [...steady(10), night(11, 130), night(12, 130)];
  reportGate(g.gh, repo, metrics, nights, "dafrick");
  g.issues[0].body = g.issues[0].body.replace('"reference":100', '"reference":130');
  g.issues[0].others = [{ author: "stranger", body: "<!-- perf-reference-unreadable -->" }];
  reportGate(g.gh, repo, metrics, [...nights, night(13, 130)], "dafrick");
  assert.equal(g.issues[0].comments.length, 1);
});

test("a run on another branch never writes into an issue", () => {
  const f = new FakeGitHub();
  const nights = [...steady(10), night(11, 130), night(12, 130)];
  reportGate(f.gh, repo, metrics, nights);
  const gh = (n: number, value: number) => ({ ...night(n, value), source: "github", cpu_model: "AMD EPYC 7763" });
  const github = [...Array.from({ length: 10 }, (_, i) => gh(i + 1, 20)), gh(12, 26)];
  const before = f.issues[0].body;
  reportGithub(f.gh, repo, metrics, github, "refs/heads/feature");
  assert.equal(f.issues[0].body, before);
  assert.deepEqual(f.writes(), ["create"]);
});

test("one date rule: a night is the UTC day its window starts, also across midnight, in the watch and the night", () => {
  const late: Machine = { id: "owner-1", window_utc: "23:30-01:00", since: "2026-12-01" };
  // The run starts on the 20th and ends on the 21st: one night, the 20th.
  assert.equal(nightOf(late, new Date("2026-12-20T23:40:00Z")), "2026-12-20");
  assert.equal(nightOf(late, new Date("2026-12-21T00:50:00Z")), "2026-12-20");
  assert.equal(nightOf(late, new Date("2026-12-21T08:00:00Z")), "2026-12-20");
  assert.equal(nightOf(machine, new Date("2026-12-21T02:40:00Z")), "2026-12-21");
  // The night's ingest run comes after midnight, dated as the job dated it: the watch finds it.
  const dir = mkdtempSync(join(tmpdir(), "perf-watch-"));
  const f = new FakeGitHub();
  f.runs = [{ id: 1, created: "2026-12-21T00:55:00Z", night: { source: "owner-1", night: nightOf(late, new Date("2026-12-20T23:40:00Z")) } }];
  watch(f.gh, repo, "dafrick", [late], new Date("2026-12-21T08:00:00Z"), dir);
  assert.equal(f.issues.length, 0);
  rmSync(dir, { recursive: true });
});

test("the issue lists only the gate machine's nights on its CPU model, and an unreadable block freezes no number", () => {
  const f = new FakeGitHub();
  const other = (n: number) => ({ ...night(n, 999), source: "github" });
  const nights = [...steady(10), other(11), night(11, 130), night(12, 130)];
  reportGate(f.gh, repo, metrics, nights);
  assert.doesNotMatch(f.issues[0].body, /999/);
  // With its block unreadable, the issue stays open with no reference: only the budget and a person decide.
  f.issues[0].body = f.issues[0].body.replace('"reference":100', '"reference":130');
  reportGate(f.gh, repo, metrics, [...nights, night(13, 130)]);
  assert.equal((readReferenceBlock(f.issues[0].body, "exit_ms") as { reference: number | null }).reference, null);
  assert.equal(f.issues[0].state, "open");
});

test("an owner's night reports to the missing-run issue: invalid with its reason, valid or skipped closes it", () => {
  const f = new FakeGitHub();
  reportOwnerNight(f.gh, repo, "dafrick", metrics, [...steady(10), night(11, 900, { valid: false, reason: "busy-pressure" })]);
  assert.match(f.issues[0].body, /owner-1 on 2026-12-11: the machine was busy \(busy-pressure\)/);
  reportOwnerNight(f.gh, repo, "dafrick", metrics, [...steady(10), night(12, 100, { valid: false, reason: "skipped-unchanged", metrics: {} })]);
  assert.equal(f.issues[0].state, "closed");
  const g = new FakeGitHub();
  reportOwnerNight(g.gh, repo, "dafrick", metrics, [night(11, 0, { valid: false, reason: "run-failed", metrics: {} })]);
  assert.match(g.issues[0].body, /the run failed/);
  reportOwnerNight(g.gh, repo, "dafrick", metrics, [...steady(10), night(12, 130)]);
  assert.equal(g.issues[0].state, "closed");
  // A valid night is also compared: two slow ones open the regression issue.
  reportOwnerNight(g.gh, repo, "dafrick", metrics, [...steady(10), night(12, 130), night(13, 130)]);
  assert.equal(g.issues.filter((i) => i.labels.includes("perf-regression")).length, 1);
});

test("a metric noisy on three consecutive valid nights opens a gate issue naming only the metric, closed once it is clean", () => {
  const noisy = (n: number) => night(n, 0, { metrics: {}, noisy: ["exit_ms"] });
  const f = new FakeGitHub();
  // Two noisy nights, an invalid one between them that does not break the run, then not yet three: nothing.
  reportGate(f.gh, repo, metrics, [...steady(10), noisy(11), night(12, 0, { valid: false, metrics: {}, reason: "busy-load" }), noisy(13)], "dafrick");
  assert.deepEqual(f.writes(), []);
  // A clean night in between restarts the count.
  reportGate(f.gh, repo, metrics, [...steady(10), noisy(11), night(12, 100), noisy(13), noisy(14)], "dafrick");
  assert.deepEqual(f.writes(), []);
  const three = [...steady(10), noisy(11), noisy(12), noisy(13)];
  reportGate(f.gh, repo, metrics, three, "dafrick");
  assert.equal(f.issues.length, 1);
  const [issue] = f.issues;
  assert.equal(issue.title, "Performance: `exit_ms` too noisy to compare on owner-1");
  assert.deepEqual(issue.labels, ["perf-noisy"]);
  assert.deepEqual(issue.assignees, ["dafrick"]);
  assert.match(issue.body, /^`exit_ms` was left out of owner-1's last three valid nights, up to 2026-12-13: noisy\./);
  // Still noisy: no second issue, no comment.
  reportGate(f.gh, repo, metrics, [...three, noisy(14)], "dafrick");
  assert.deepEqual(f.writes(), ["create"]);
  // Clean again: closed with one comment.
  reportGate(f.gh, repo, metrics, [...three, noisy(14), night(15, 100)], "dafrick");
  assert.equal(issue.state, "closed");
  assert.match(issue.comments[0], /`exit_ms` is clean again on owner-1 on 2026-12-15; closing\./);
  // A metric not in metrics.json, named in `noisy`, never reaches an issue.
  const g = new FakeGitHub();
  const odd = (n: number) => night(n, 100, { noisy: ["free text"] });
  reportGate(g.gh, repo, metrics, [...steady(10), odd(11), odd(12), odd(13)], "dafrick");
  assert.deepEqual(g.writes(), []);
});

test("noisy nights are counted per source: one source's nights neither add to nor reset another's streak", () => {
  const noisy = (n: number, source: string) => night(n, 0, { source, metrics: {}, noisy: ["exit_ms"] });
  const clean = (n: number, source: string) => night(n, 100, { source });
  // The owner's streak, with clean GitHub nights between: it still reaches three, and the issue names the owner.
  const f = new FakeGitHub();
  reportNoisy(f.gh, metrics, [noisy(11, "owner-1"), clean(12, "github"), noisy(13, "owner-1"), clean(14, "github"), noisy(15, "owner-1")], "owner-1", "dafrick");
  assert.deepEqual(f.issues.map((i) => i.title), ["Performance: `exit_ms` too noisy to compare on owner-1"]);
  // A clean GitHub night after it closes nothing of the owner's.
  reportNoisy(f.gh, metrics, [noisy(11, "owner-1"), noisy(13, "owner-1"), noisy(15, "owner-1"), clean(16, "github")], "github", "dafrick");
  assert.equal(f.issues[0].state, "open");
  // GitHub's streak, with clean owner nights between: an issue about GitHub only.
  const g = new FakeGitHub();
  reportNoisy(g.gh, metrics, [noisy(11, "github"), clean(12, "owner-1"), noisy(13, "github"), clean(14, "owner-1"), noisy(15, "github")], "github", "dafrick");
  assert.deepEqual(g.issues.map((i) => i.title), ["Performance: `exit_ms` too noisy to compare on github"]);
  assert.match(g.issues[0].body, /github's last three valid nights/);
  // Three noisy nights from two sources together are no streak at all.
  const h = new FakeGitHub();
  reportNoisy(h.gh, metrics, [noisy(11, "github"), noisy(12, "owner-1"), noisy(13, "github")], "owner-1", "dafrick");
  reportNoisy(h.gh, metrics, [noisy(11, "github"), noisy(12, "owner-1"), noisy(13, "github")], "github", "dafrick");
  assert.deepEqual(h.writes(), []);
});

test("issue bodies hold no free text from a night: its CPU model and image never appear", () => {
  const f = new FakeGitHub();
  const odd = { cpu_model: "AMD @someone `x` ::stop-commands::", image: "evil<script>" } as Partial<Night>;
  const nights = [...steady(10), night(11, 130), night(12, 130)].map((n) => ({ ...n, ...odd }));
  reportOwnerNight(f.gh, repo, "dafrick", metrics, nights);
  reportOwnerNight(f.gh, repo, "dafrick", metrics, [...nights, { ...night(13, 0, { valid: false, reason: "busy-cpu", metrics: {} }), ...odd }]);
  const written = f.calls.filter(([a]) => a === "issue").flatMap((c) => c);
  assert.ok(f.issues.length >= 2);
  for (const text of written) assert.doesNotMatch(text, /someone|stop-commands|script/, text);
});

test("a refused night reports its check on the listed machine's missing-run issue, or on every started one", () => {
  const now = new Date("2026-12-21T04:10:00Z");
  const other: Machine = { ...machine, id: "owner-2" };
  const f = new FakeGitHub();
  reportRefused(f.gh, "dafrick", [machine, other], { machine: "owner-1", reason: "signature" }, now);
  assert.match(f.issues[0].body, /owner-1 on 2026-12-21: the payload was refused \(signature\)/);
  assert.equal(f.issues.length, 1);
  const g = new FakeGitHub();
  reportRefused(g.gh, "dafrick", [machine, { ...other, since: undefined }], { machine: null, reason: "schema" }, now);
  assert.match(g.issues[0].body, /owner-1 on 2026-12-21: the payload was refused \(schema\)/);
  assert.equal(g.issues[0].comments.length, 0);
  assert.throws(() => reportRefused(g.gh, "dafrick", [machine], { machine: null, reason: "because" }, now), /no known reason/);
});

test("a replay (stale or duplicate) is not a missed night: no missing-run issue opens or gets a comment", () => {
  const now = new Date("2026-12-21T04:10:00Z");
  const f = new FakeGitHub();
  reportMissing(f.gh, "dafrick", "owner-1", "2026-12-20", { reason: "no-run" });
  for (const reason of ["stale", "duplicate"]) {
    reportRefused(f.gh, "dafrick", [machine], { machine: "owner-1", reason }, now);
    reportRefused(f.gh, "dafrick", [machine], { machine: null, reason }, now);
  }
  assert.deepEqual(f.writes(), ["create"]);
  const g = new FakeGitHub();
  reportRefused(g.gh, "dafrick", [machine], { machine: "owner-1", reason: "stale" }, now);
  assert.deepEqual(g.writes(), []);
});

test("a machine's report takes its source from the stored night, which must name a listed machine", () => {
  assert.equal(machineOf({ ...night(1, 1), source: "owner-1" }, [machine]), "owner-1");
  assert.throws(() => machineOf({ ...night(1, 1), source: "owner-9" }, [machine]), /not a listed machine/);
  assert.throws(() => machineOf({ ...night(1, 1), source: "github" }, [machine]), /not a listed machine/);
});

test("the token's expiry warns from 14 days ahead", () => {
  const now = new Date("2026-12-21T04:00:00Z");
  assert.equal(tokenWarning("2027-01-10 12:00:00 UTC", now), undefined);
  assert.match(tokenWarning("2027-01-03 12:00:00 UTC", now) ?? "", /expires on 2027-01-03, in 13 days/);
  assert.match(tokenWarning("2026-12-20 12:00:00 UTC", now) ?? "", /expired on 2026-12-20/);
  assert.equal(tokenWarning(undefined, now), undefined);
});

test("an owner's night that leaves a metric noisy for the third time opens its perf-noisy issue, assigned to the owner", () => {
  const f = new FakeGitHub();
  const noisy = (n: number) => night(n, 0, { metrics: {}, noisy: ["exit_ms"] });
  reportOwnerNight(f.gh, repo, "dafrick", metrics, [...steady(10), noisy(11), noisy(12), noisy(13)]);
  const issue = f.issues.find((i) => i.labels.includes("perf-noisy"));
  assert.deepEqual(issue?.assignees, ["dafrick"]);
});
