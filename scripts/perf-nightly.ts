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
import type { BusyReason } from "./perf-report.ts";
import { lastNight, readMachines } from "./perf-report.ts";
import { assess, cpuModel, ghCli, lastCommit, nightFrom, readMetrics, readWindow, today } from "./perf.ts";
import type { Night } from "./perf.ts";
import { namespace } from "./perf-ingest.ts";

// ---- The commit ------------------------------------------------------------------------------------------------

/** The newest of `commits` (main's, newest first) whose `required` check run succeeded. */
export async function pickCommit(get: (path: string) => unknown, repo: string, commits: string[]): Promise<string | undefined> {
  for (const sha of commits) {
    const r = (await get(`repos/${repo}/commits/${sha}/check-runs?check_name=required&per_page=100`)) as { check_runs: { conclusion: string | null }[] };
    if (r.check_runs.some((c) => c.conclusion === "success")) return sha;
  }
  return undefined;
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
  const spread = !nightFrom({ runs: 0, samples }, { source: about.machine, commit: about.commit, night: about.night }).valid;
  const reason = busy ?? (spread ? "spread" : undefined);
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

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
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

/** `perf.ts run --runs <n>` in `dir`'s dev shell, while `sample` is called every 10 s; the samples of runs.json. */
async function measure(dir: string, runs: number, sample: () => void): Promise<Record<string, number[]>> {
  const timer = setInterval(sample, 10_000);
  try {
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn("nix", ["develop", dir, "-c", "node", "scripts/dev.ts", "env", "--", "node", "scripts/perf.ts", "run", "--runs", String(runs)], { cwd: dir, stdio: "inherit" });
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
  // Only gh's own calls see the token.
  process.env.GH_TOKEN = readFileSync(env.EARFUL_PERF_TOKEN_PATH!, "utf8").trim();
  const repo = repoName(clone);
  const machine = readMachines().find((m) => m.id === machineId);
  if (!machine) throw new Error(`nightly: ${machineId} is not in scripts/perf/machines.json`);

  const mainCommits = git(clone, ["rev-list", "--first-parent", "-n", "30", "origin/main"]).split("\n");
  const commit = await pickCommit(publicGet, repo, mainCommits);
  if (!commit) throw new Error("nightly: no commit of main's last 30 passed `required`");
  if (spawnSync("git", ["merge-base", "--is-ancestor", commit, "origin/main"], { cwd: clone }).status !== 0) throw new Error(`nightly: ${commit} is not an ancestor of origin/main`);

  const cpu = cpuModel(readFileSync("/proc/cpuinfo", "utf8"))?.replace(/[^A-Za-z0-9 ._()@:-]/g, "").slice(0, 64);
  const window = (() => {
    const dir = mkdtempSync(join(tmpdir(), "perf-nightly-"));
    try {
      return readWindow(ghCli, repo, { source: machineId, cpu_model: cpu, today: today() }, dir, "perf-ingest.yml");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  const expires = tokenExpiry(ghCli(["api", "--include", `repos/${repo}`]))?.replace(/[^A-Za-z0-9 ._()@:-]/g, "").slice(0, 64);
  const about = { machine: machineId, commit, night: lastNight(machine, new Date()).night, ...(cpu ? { cpu_model: cpu } : {}), ...(expires ? { token_expires: expires } : {}) };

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
    const calibrations = window.filter((n) => n.valid && n.metrics.cpu_calibration_ms !== undefined).slice(-14);
    const busy = busyReason({
      startLoad,
      pressures,
      throttle: [throttleBefore, sampler.throttle()],
      outside,
      ...(samples.cpu_calibration_ms ? { calibration: median(samples.cpu_calibration_ms) } : {}),
      ...(calibrations.length >= 5 ? { calibrationReference: median(calibrations.map((n) => n.metrics.cpu_calibration_ms)) } : {}),
    });
    payload = nightPayload(about, samples, busy);

    // The same-night re-run (design 8): when a metric is suspect, if both commits' five runs fit the window.
    if (payload.valid) {
      const tonight: Night = { source: machineId, cpu_model: cpu, night: about.night, commit, valid: true, metrics: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, median(v)])) };
      const suspect = readMetrics().map((m) => assess(m, [...window, tonight], {})).find((a) => a.status === "suspect" && a.goodCommit);
      const [eh, em] = machine.window_utc.split("-")[1].split(":").map(Number);
      const end = new Date(`${about.night}T00:00:00Z`).getTime() + (eh * 60 + em) * 60_000 + (machine.window_utc.split("-")[1] <= machine.window_utc.split("-")[0] ? 86_400_000 : 0);
      if (suspect?.goodCommit && Date.now() + 2.2 * seconds * 1000 < end) {
        const base = worktree(clone, "base", suspect.goodCommit);
        const runs: Record<"base" | "head", Record<string, number[]>[]> = { base: [], head: [] };
        for (let i = 1; i <= 5; i++) {
          for (const which of ["base", "head"] as const) runs[which].push(await measure(which === "base" ? base : head, 1, () => pressures.push(sampler.pressure())));
        }
        const r = interleave((which, i) => Object.fromEntries(Object.entries(runs[which][i - 1]).map(([k, v]) => [k, v[0]])));
        payload = nightPayload(about, samples, busyReason({ startLoad, pressures, throttle: [throttleBefore, sampler.throttle()], outside }), { base_commit: suspect.goodCommit, ...r });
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
  const signed = spawnSync("ssh-keygen", ["-Y", "sign", "-q", "-f", key, "-n", namespace, file], { encoding: "utf8" });
  if (signed.status !== 0) throw new Error("nightly: ssh-keygen -Y sign failed");
  ghCli(dispatchArgs(repo, { night: text, signature: readFileSync(`${file}.sig`, "utf8"), machine: machineId }));
  console.log(`nightly: dispatched ${payload.valid ? "a valid" : `a ${payload.reason ?? "invalid"}`} night of ${commit.slice(0, 12)}`);
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
