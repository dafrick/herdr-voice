// The owner's machine's nightly job (nightly-performance design 10, 11; task 3.4), started by scripts/perf/nightly.sh
// in the dev shell with its inputs checked:
// 1. picks main's newest commit whose `required` check succeeded (the public API, no token), and checks that it is
//    an ancestor of origin/main;
// 2. if the gate's last night measured it too, reports a `skipped-unchanged` night;
// 3. otherwise measures five runs in a clean worktree, sampling the busy checks of design 11 throughout, and when a
//    metric is suspect and the night window allows, re-runs the last good commit and tonight's, interleaved;
// 4. signs the night with the machine's key and dispatches perf-ingest.yml on main.
// Nothing here decides a regression: perf-ingest.yml compares what it verified.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BusyReason, Machine } from "./perf-report.ts";
import { nightOf, readMachines, windowOffsets } from "./perf-report.ts";
import { assess, cpuModel, lastCommit, readMetrics, readWindow, today } from "./perf.ts";
import type { Night } from "./perf.ts";
import { namespace } from "./perf-ingest.ts";

// ---- The commit ------------------------------------------------------------------------------------------------

/** The newest of `commits` (main's, newest first) on which CI's own workflow succeeded for a push to main. */
export async function pickCommit(get: (path: string) => unknown, repo: string, commits: string[]): Promise<string | undefined> {
  for (const sha of commits) {
    const r = (await get(`repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=100`)) as {
      workflow_runs: { event: string; head_branch: string; conclusion: string | null; path: string }[];
    };
    if (r.workflow_runs.some((w) => w.event === "push" && w.head_branch === "main" && w.conclusion === "success" && w.path === ".github/workflows/ci.yml")) return sha;
  }
  return undefined;
}

// ---- Secrets ---------------------------------------------------------------------------------------------------

/** What no child may see: the token, where it is, the credentials and the signing key. */
const secrets = ["GH_TOKEN", "GITHUB_TOKEN", "EARFUL_PERF_TOKEN_PATH", "EARFUL_PERF_TOKEN_FILE", "CREDENTIALS_DIRECTORY", "EARFUL_PERF_SIGN_KEY"];

/** `env` without the secrets, for every child: builds, the measured code, git and ssh-keygen. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !secrets.includes(e[0])));
}

/** gh with the token, which only gh sees. */
function ghWith(token: string) {
  return (args: string[]): string => {
    const r = spawnSync("gh", args, { encoding: "utf8", env: { ...childEnv(), GH_TOKEN: token } });
    if (r.status !== 0) throw new Error(`nightly: gh ${args.slice(0, 2).join(" ")} failed: ${(r.stderr ?? "").trim()}`);
    return r.stdout;
  };
}

// ---- The busy checks (design 11) -------------------------------------------------------------------------------

export interface Sampler {
  /** The 1-minute load. */
  load(): number;
  /** `/proc/pressure/cpu` `some avg10`, in percent. */
  pressure(): number;
  /** CPU seconds: all busy time on the machine, and this job's cgroup's. */
  cpu(): { busy: number; own: number };
  /** The sum of the thermal throttle counters. */
  throttle(): number;
}

/** USER_HZ, the unit of /proc/stat. */
const ticksPerSecond = 100;

/** A sampler over `root`'s /proc and /sys (the real ones by default; fake ones in tests). */
export function procSampler(root = "/"): Sampler {
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  return {
    load: () => Number(read("proc/loadavg").split(" ")[0]),
    pressure: () => Number(read("proc/pressure/cpu").match(/^some avg10=([\d.]+)/m)?.[1] ?? Number.NaN),
    cpu: () => {
      const [user, nice, system, , , irq, softirq, steal] = read("proc/stat").split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
      const cgroup = read("proc/self/cgroup").match(/^0::(\/.*)$/m)?.[1] ?? "/";
      const usage = Number(read(join("sys/fs/cgroup", cgroup, "cpu.stat")).match(/^usage_usec (\d+)$/m)?.[1] ?? Number.NaN);
      return { busy: (user + nice + system + irq + softirq + steal) / ticksPerSecond, own: usage / 1e6 };
    },
    throttle: () => {
      const cpus = join(root, "sys/devices/system/cpu");
      let sum = 0;
      for (const cpu of existsSync(cpus) ? readdirSync(cpus) : []) {
        const dir = join(cpus, cpu, "thermal_throttle");
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir)) if (f.endsWith("_throttle_count")) sum += Number(readFileSync(join(dir, f), "utf8"));
      }
      return sum;
    },
  };
}

/** What the samples of a night say, in design 11's order: the first check that trips, or none. */
export function busyReason(s: {
  startLoad: number;
  pressures: number[];
  throttle: [number, number];
  /** CPU time outside this job, as a share of one core over the run. */
  outside: number;
  calibration?: number;
  calibrationReference?: number;
}): BusyReason | undefined {
  if (s.startLoad > 0.5) return "busy-load";
  if (s.pressures.some((p) => p > 5)) return "busy-pressure";
  if (s.outside > 0.05) return "busy-cpu";
  if (s.throttle[1] > s.throttle[0]) return "throttled";
  if (s.calibration !== undefined && s.calibrationReference !== undefined && Math.abs(s.calibration / s.calibrationReference - 1) > 0.1) return "calibration";
  return undefined;
}

/** The busy check of one measured stretch: its samples, and the machine's earlier calibrations for the reference. */
export function busyOfNight(
  during: { startLoad: number; pressures: number[]; throttle: [number, number]; outside: number },
  samples: Record<string, number[]>,
  earlierCalibrations: number[],
): BusyReason | undefined {
  const last = earlierCalibrations.slice(-14);
  return busyReason({
    ...during,
    ...(samples.cpu_calibration_ms ? { calibration: median(samples.cpu_calibration_ms) } : {}),
    ...(last.length >= 5 ? { calibrationReference: median(last) } : {}),
  });
}

/** The end of `night`'s window: the deadline for a same-night re-run. */
export function windowEnd(machine: Machine, night: string): Date {
  return new Date(Date.parse(`${night}T00:00:00Z`) + windowOffsets(machine).end);
}

// ---- The re-run and the payload --------------------------------------------------------------------------------

/** Five runs of each commit, interleaved base, head, base, head…, so a slow stretch of the night hits both. */
export function interleave(runOnce: (which: "base" | "head", i: number) => Record<string, number>, n = 5) {
  const base: Record<string, number[]> = {};
  const head: Record<string, number[]> = {};
  for (let i = 1; i <= n; i++) {
    for (const [which, into] of [["base", base], ["head", head]] as const) {
      for (const [k, v] of Object.entries(runOnce(which, i))) (into[k] ??= []).push(v);
    }
  }
  return { base, head };
}

const asRuns = (samples: Record<string, number[]>) => Object.fromEntries(Object.entries(samples).map(([k, runs]) => [k, { runs }]));

/** The night as perf-ingest.yml accepts it (scripts/perf/night.schema.json): every run, and the reason a night is not valid. */
export function nightPayload(
  about: { machine: string; commit: string; night: string; cpu_model?: string; token_expires?: string },
  samples: Record<string, number[]>,
  busy: BusyReason | "skipped-unchanged" | undefined,
  rerun?: { base_commit: string; base: Record<string, number[]>; head: Record<string, number[]> },
) {
  // A noisy metric is not the machine's reason: ingest leaves it out on arrival, and the night still counts.
  const reason = busy;
  return {
    schema: 1 as const,
    ...about,
    valid: reason === undefined,
    ...(reason ? { reason } : {}),
    metrics: asRuns(samples),
    ...(rerun ? { rerun: { base_commit: rerun.base_commit, base: asRuns(rerun.base), head: asRuns(rerun.head) } } : {}),
  };
}

// ---- GitHub ----------------------------------------------------------------------------------------------------

/** The token's expiry from the `github-authentication-token-expiration` header of a `gh api --include` response. */
export function tokenExpiry(response: string): string | undefined {
  return response.match(/^github-authentication-token-expiration:\s*([^\r\n]+?)\s*$/im)?.[1];
}

/** The gh arguments that dispatch perf-ingest.yml on main with the night. */
export function dispatchArgs(repo: string, inputs: { night: string; signature: string; machine: string }): string[] {
  return [
    "api",
    "--method",
    "POST",
    `repos/${repo}/actions/workflows/perf-ingest.yml/dispatches`,
    "-f",
    "ref=main",
    "-f",
    `inputs[night]=${inputs.night}`,
    "-f",
    `inputs[signature]=${inputs.signature}`,
    "-f",
    `inputs[machine]=${inputs.machine}`,
  ];
}

// ---- The job ---------------------------------------------------------------------------------------------------

/** git with no hooks and no fsmonitor, whatever the shared .git/config says, and no secret in its environment. */
function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, encoding: "utf8", env: childEnv() });
  if (r.status !== 0) throw new Error(`nightly: git ${args[0]} failed: ${(r.stderr ?? "").trim()}`);
  return r.stdout.trim();
}

/** The repo as `owner/name`, from origin's URL. */
function repoName(clone: string): string {
  const url = git(clone, ["remote", "get-url", "origin"]);
  const m = url.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/);
  if (!m) throw new Error("nightly: origin is not a GitHub repository");
  return m[1];
}

/** A public API read, without a token. */
async function publicGet(path: string): Promise<unknown> {
  const r = await fetch(`https://api.github.com/${path}`, { headers: { accept: "application/vnd.github+json", "user-agent": "herdr-voice-perf" } });
  if (!r.ok) throw new Error(`nightly: GET ${path.split("?")[0]} gave ${r.status}`);
  return r.json();
}

/** A clean, detached worktree of `commit` under the clone's .dev/perf-nightly/<name>. */
function worktree(clone: string, name: string, commit: string): string {
  const dir = join(clone, ".dev/perf-nightly", name);
  if (existsSync(dir)) git(clone, ["worktree", "remove", "--force", dir]);
  git(clone, ["worktree", "add", "--detach", "--force", dir, commit]);
  return dir;
}

/** How a measurement is started: the dev shell of `dir`, with no secret in its environment. */
export function measureSpawn(dir: string, runs: number, env: NodeJS.ProcessEnv = process.env) {
  return {
    command: "nix",
    args: ["develop", dir, "-c", "node", "scripts/dev.ts", "env", "--", "node", "scripts/perf.ts", "run", "--runs", String(runs)],
    options: { cwd: dir, stdio: "inherit" as const, env: childEnv(env) },
  };
}

/** `perf.ts run --runs <n>` in `dir`'s dev shell, while `sample` is called every 10 s; the samples of runs.json. */
async function measure(dir: string, runs: number, sample: () => void): Promise<Record<string, number[]>> {
  const timer = setInterval(sample, 10_000);
  try {
    const m = measureSpawn(dir, runs);
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(m.command, m.args, m.options);
      child.on("exit", resolve);
    });
    if (code !== 0) throw new Error(`nightly: perf.ts run failed in ${dir}`);
  } finally {
    clearInterval(timer);
  }
  return (JSON.parse(readFileSync(join(dir, ".dev/perf/runs.json"), "utf8")) as { samples: Record<string, number[]> }).samples;
}

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

async function main(): Promise<void> {
  const env = process.env;
  const clone = env.EARFUL_PERF_REPO!;
  const machineId = env.EARFUL_PERF_MACHINE!;
  const key = env.EARFUL_PERF_SIGN_KEY!;
  // Only gh sees the token: no child (git, the builds, the measured code, ssh-keygen) has it or its path.
  const gh = ghWith(readFileSync(env.EARFUL_PERF_TOKEN_PATH!, "utf8").trim());
  const repo = repoName(clone);
  const machine = readMachines().find((m) => m.id === machineId);
  if (!machine) throw new Error(`nightly: ${machineId} is not in scripts/perf/machines.json`);

  const mainCommits = git(clone, ["rev-list", "--first-parent", "-n", "30", "origin/main"]).split("\n");
  const commit = await pickCommit(publicGet, repo, mainCommits);
  if (!commit) throw new Error("nightly: CI passed on none of main's last 30 commits");
  if (spawnSync("git", ["merge-base", "--is-ancestor", commit, "origin/main"], { cwd: clone, env: childEnv() }).status !== 0) throw new Error(`nightly: ${commit} is not an ancestor of origin/main`);

  const cpu = cpuModel(readFileSync("/proc/cpuinfo", "utf8"))?.replace(/[^A-Za-z0-9 ._()@:-]/g, "").slice(0, 64);
  const window = (() => {
    const dir = mkdtempSync(join(tmpdir(), "perf-nightly-"));
    try {
      return readWindow(gh, repo, { source: machineId, cpu_model: cpu, today: today() }, dir, "perf-ingest.yml");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  const expires = tokenExpiry(gh(["api", "--include", `repos/${repo}`]))?.replace(/[^A-Za-z0-9 ._()@:-]/g, "").slice(0, 64);
  const about = { machine: machineId, commit, night: nightOf(machine, new Date()), ...(cpu ? { cpu_model: cpu } : {}), ...(expires ? { token_expires: expires } : {}) };

  let payload: ReturnType<typeof nightPayload>;
  if (lastCommit(window) === commit) {
    payload = nightPayload(about, {}, "skipped-unchanged");
  } else {
    const head = worktree(clone, "head", commit);
    const sampler = procSampler();
    const startLoad = sampler.load();
    const pressures: number[] = [];
    const throttleBefore = sampler.throttle();
    const cpuBefore = sampler.cpu();
    const t0 = Date.now();
    const samples = await measure(head, 5, () => pressures.push(sampler.pressure()));
    const cpuAfter = sampler.cpu();
    const seconds = (Date.now() - t0) / 1000;
    const outside = (cpuAfter.busy - cpuBefore.busy - (cpuAfter.own - cpuBefore.own)) / seconds;
    const calibrations = window.filter((n) => n.valid && n.metrics.cpu_calibration_ms !== undefined).map((n) => n.metrics.cpu_calibration_ms);
    const busy = busyOfNight({ startLoad, pressures, throttle: [throttleBefore, sampler.throttle()], outside }, samples, calibrations);
    payload = nightPayload(about, samples, busy);

    // The same-night re-run (design 8): when a metric is suspect, if both commits' five runs fit the window.
    if (payload.valid) {
      const tonight: Night = { source: machineId, cpu_model: cpu, night: about.night, commit, valid: true, metrics: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, median(v)])) };
      const suspect = readMetrics().map((m) => assess(m, [...window, tonight], {})).find((a) => a.status === "suspect" && a.goodCommit);
      const end = windowEnd(machine, about.night).getTime();
      if (suspect?.goodCommit && Date.now() + 2.2 * seconds * 1000 < end) {
        const base = worktree(clone, "base", suspect.goodCommit);
        const runs: Record<"base" | "head", Record<string, number[]>[]> = { base: [], head: [] };
        for (let i = 1; i <= 5; i++) {
          for (const which of ["base", "head"] as const) runs[which].push(await measure(which === "base" ? base : head, 1, () => pressures.push(sampler.pressure())));
        }
        const r = interleave((which, i) => Object.fromEntries(Object.entries(runs[which][i - 1]).map(([k, v]) => [k, v[0]])));
        payload = nightPayload(about, samples, busyOfNight({ startLoad, pressures, throttle: [throttleBefore, sampler.throttle()], outside }, samples, calibrations), { base_commit: suspect.goodCommit, ...r });
      }
    }
  }

  // Sign exactly the text that is sent.
  const out = join(clone, ".dev/perf-nightly");
  mkdirSync(out, { recursive: true });
  const text = JSON.stringify(payload);
  const file = join(out, "night.json");
  writeFileSync(file, text);
  rmSync(`${file}.sig`, { force: true });
  const signed = spawnSync("ssh-keygen", ["-Y", "sign", "-q", "-f", key, "-n", namespace, file], { encoding: "utf8", env: childEnv() });
  if (signed.status !== 0) throw new Error("nightly: ssh-keygen -Y sign failed");
  gh(dispatchArgs(repo, { night: text, signature: readFileSync(`${file}.sig`, "utf8"), machine: machineId }));
  console.log(`nightly: dispatched ${payload.valid ? "a valid" : `a ${payload.reason ?? "invalid"}`} night of ${commit.slice(0, 12)}`);
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
