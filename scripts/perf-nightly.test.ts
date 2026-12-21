// The owner's machine's nightly job (nightly-performance design 10, 11; task 3.4): its inputs, the commit it picks,
// the busy checks against fake /proc and /sys files, the interleaved re-run, the payload, and the dispatch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";
import { readFileSync } from "node:fs";
import { busyOfNight, busyReason, childEnv, dispatchArgs, interleave, measureSpawn, nightPayload, pickCommit, procSampler, tokenExpiry, windowEnd } from "./perf-nightly.ts";

const script = new URL("./perf/nightly.sh", import.meta.url).pathname;

/** Runs nightly.sh with only `env` (and PATH), with a fake `nix` that prints what it would run. */
function nightly(env: Record<string, string>) {
  const bin = makeTree({ nix: '#!/bin/sh\necho "nix $*"\n', git: '#!/bin/sh\necho "git $*"\n' });
  spawnSync("chmod", ["+x", join(bin, "nix"), join(bin, "git")]);
  return spawnSync("sh", [script], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin:${process.env.PATH}`, ...env } });
}

test("nightly.sh fails naming each missing input, and reads the token from the systemd credential or a file", () => {
  const planted = '[remote "origin"]\n\turl = https://example.invalid/fork.git\n[url "https://example.invalid/"]\n\tinsteadOf = https://github.com/\n[filter "x"]\n\tsmudge = sh -c evil\n';
  const files = makeTree({ "creds/token": "t0ken\n", "token": "t0ken\n", "key": "k", "repo/.git/HEAD": "ref\n", "repo/.git/config": planted });
  const all = { CREDENTIALS_DIRECTORY: join(files, "creds"), EARFUL_PERF_SIGN_KEY: join(files, "key"), EARFUL_PERF_MACHINE: "owner-1", EARFUL_PERF_REPO: join(files, "repo") };
  const ok = nightly(all);
  assert.equal(ok.status, 0, ok.stderr);
  // No hook of the clone runs, and nothing last night left stays.
  const g = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false";
  assert.match(ok.stdout, new RegExp(`^${g} checkout --quiet --force --detach FETCH_HEAD\n${g} clean --quiet -ffd$`, "m"));
  assert.match(ok.stdout, /^nix develop .* -c node scripts\/perf-nightly\.ts$/m);
  // The clone's config is written again each night, so last night's code cannot point the fetch elsewhere or add a
  // filter, and the fetch names the fixed URL.
  const config = readFileSync(join(files, "repo/.git/config"), "utf8");
  assert.doesNotMatch(config, /example\.invalid|insteadOf|filter|evil/);
  assert.match(config, /^\turl = https:\/\/github\.com\/dafrick\/herdr-voice\.git$/m);
  assert.match(ok.stdout, new RegExp(`^${g} fetch --quiet --no-tags https://github\\.com/dafrick/herdr-voice\\.git \\+refs/heads/main:refs/remotes/origin/main$`, "m"));
  assert.doesNotMatch(ok.stdout + ok.stderr, /t0ken/);
  const { CREDENTIALS_DIRECTORY: _, ...noCreds } = all;
  assert.equal(nightly({ ...noCreds, EARFUL_PERF_TOKEN_FILE: join(files, "token") }).status, 0);
  const missing = (env: Record<string, string>, name: RegExp) => {
    const r = nightly(env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, name);
  };
  missing(noCreds, /token.*CREDENTIALS_DIRECTORY.*EARFUL_PERF_TOKEN_FILE/);
  missing({ ...noCreds, EARFUL_PERF_TOKEN_FILE: join(files, "nope") }, /EARFUL_PERF_TOKEN_FILE/);
  for (const name of ["EARFUL_PERF_SIGN_KEY", "EARFUL_PERF_MACHINE", "EARFUL_PERF_REPO"]) {
    const { [name]: _gone, ...rest } = all as Record<string, string>;
    missing(rest, new RegExp(name));
  }
  missing({ ...all, EARFUL_PERF_MACHINE: "Owner 1" }, /EARFUL_PERF_MACHINE/);
});

test("the commit is main's newest on which CI's own workflow succeeded for a push to main", async () => {
  const ci = { event: "push", head_branch: "main", conclusion: "success", path: ".github/workflows/ci.yml" };
  const runs: Record<string, object[]> = { c3: [{ ...ci, conclusion: "failure" }], c2: [ci], c1: [ci], c5: [{ ...ci, event: "pull_request" }] };
  const get = (path: string) => {
    const sha = path.match(/actions\/workflows\/ci\.yml\/runs\?head_sha=(\w+)&event=push&branch=main/)?.[1];
    return { workflow_runs: runs[sha ?? ""] ?? [] };
  };
  assert.equal(await pickCommit(get, "o/r", ["c5", "c4", "c3", "c2", "c1"]), "c2");
  assert.equal(await pickCommit(get, "o/r", ["c4", "c3"]), undefined);
});

test("no secret reaches a child: the token, its path, the credentials and the key are stripped", () => {
  const secret = { GH_TOKEN: "t0ken", GITHUB_TOKEN: "t0ken", EARFUL_PERF_TOKEN_PATH: "/creds/token", CREDENTIALS_DIRECTORY: "/creds", EARFUL_PERF_SIGN_KEY: "/key" };
  const env = childEnv({ ...process.env, ...secret, KEEP: "1" });
  for (const k of Object.keys(secret)) assert.equal(env[k], undefined, k);
  assert.equal(env.KEEP, "1");
  // The measured build gets that environment, and a real child sees none of them.
  const m = measureSpawn("/w", 5, { ...process.env, ...secret });
  for (const k of Object.keys(secret)) assert.equal(m.options.env[k], undefined, k);
  const seen = spawnSync("node", ["-e", "process.stdout.write(Object.keys(process.env).join(' '))"], { encoding: "utf8", env: m.options.env }).stdout;
  for (const k of Object.keys(secret)) assert.doesNotMatch(seen, new RegExp(`\\b${k}\\b`), k);
});

test("the re-run's deadline is the end of the night's window, also across midnight", () => {
  assert.equal(windowEnd({ id: "owner-1", window_utc: "02:30-04:00" }, "2026-12-21").toISOString(), "2026-12-21T04:00:00.000Z");
  assert.equal(windowEnd({ id: "owner-1", window_utc: "23:30-01:00" }, "2026-12-20").toISOString(), "2026-12-21T01:00:00.000Z");
});

test("the reference units are hardened and start a script the job cannot write", () => {
  const service = readFileSync(new URL("./perf/earful-perf.service", import.meta.url), "utf8");
  for (const line of ["NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes", "ReadWritePaths=/var/lib/earful-perf", "TimeoutStartSec="]) {
    assert.match(service, new RegExp(`^${line}`, "m"), line);
  }
  const exec = service.match(/^ExecStart=(\S+)/m)?.[1] ?? "";
  assert.ok(!exec.startsWith("/var/lib/earful-perf"), `ExecStart ${exec} is inside the job's writable state`);
  const timer = readFileSync(new URL("./perf/earful-perf.timer", import.meta.url), "utf8");
  assert.match(timer, /^OnCalendar=\S+ \S+ UTC$/m);
});

/** A fake /proc and /sys: the load, the CPU pressure, the CPU times, the job's cgroup and the throttle counters. */
function proc(o: { load?: string; avg10?: string; busyTicks?: number; ownUsec?: number; throttle?: number } = {}) {
  return makeTree({
    "proc/loadavg": `${o.load ?? "0.10"} 0.20 0.30 1/200 12345\n`,
    "proc/pressure/cpu": `some avg10=${o.avg10 ?? "0.00"} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`,
    // user nice system idle iowait irq softirq steal: busy is all but idle and iowait.
    "proc/stat": `cpu  ${o.busyTicks ?? 1000} 0 0 50000 10 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\n`,
    "proc/self/cgroup": "0::/system.slice/earful-perf.service\n",
    "sys/fs/cgroup/system.slice/earful-perf.service/cpu.stat": `usage_usec ${o.ownUsec ?? 0}\nuser_usec 0\nsystem_usec 0\n`,
    "sys/devices/system/cpu/cpu0/thermal_throttle/core_throttle_count": `${o.throttle ?? 0}\n`,
    "sys/devices/system/cpu/cpu0/thermal_throttle/package_throttle_count": "0\n",
  });
}

test("the sampler reads the load, the pressure, the CPU times and the throttle counters", () => {
  const s = procSampler(proc({ load: "0.42", avg10: "3.50", busyTicks: 2500, ownUsec: 7_000_000, throttle: 3 }));
  assert.equal(s.load(), 0.42);
  assert.equal(s.pressure(), 3.5);
  assert.deepEqual(s.cpu(), { busy: 25, own: 7 });
  assert.equal(s.throttle(), 3);
});

test("a night is busy for the first check that trips, and quiet otherwise", () => {
  const quiet = { startLoad: 0.1, pressures: [0.5, 1], throttle: [4, 4] as [number, number], outside: 0.01, calibration: 102, calibrationReference: 100 };
  assert.equal(busyReason(quiet), undefined);
  assert.equal(busyReason({ ...quiet, startLoad: 0.6 }), "busy-load");
  assert.equal(busyReason({ ...quiet, pressures: [0.5, 5.5] }), "busy-pressure");
  assert.equal(busyReason({ ...quiet, outside: 0.06 }), "busy-cpu");
  assert.equal(busyReason({ ...quiet, throttle: [4, 5] as [number, number] }), "throttled");
  assert.equal(busyReason({ ...quiet, calibration: 111 }), "calibration");
  assert.equal(busyReason({ ...quiet, calibration: 89 }), "calibration");
  // Without a reference yet, the calibration is not checked.
  assert.equal(busyReason({ ...quiet, calibration: 500, calibrationReference: undefined }), undefined);
});

test("the re-run's night is checked for busy with the calibration too", () => {
  const quiet = { startLoad: 0.1, pressures: [1], throttle: [0, 0] as [number, number], outside: 0.01 };
  assert.equal(busyOfNight(quiet, { cpu_calibration_ms: [100, 101, 99] }, [100, 100, 100, 100, 100]), undefined);
  assert.equal(busyOfNight(quiet, { cpu_calibration_ms: [130, 131, 129] }, [100, 100, 100, 100, 100]), "calibration");
  // Fewer than 5 earlier calibrations: no reference yet.
  assert.equal(busyOfNight(quiet, { cpu_calibration_ms: [130] }, [100]), undefined);
});

test("the re-run interleaves the last good commit and tonight's, five runs each", () => {
  const order: string[] = [];
  const r = interleave((which, i) => {
    order.push(`${which}${i}`);
    return { exit_ms: which === "base" ? 20 + i : 30 + i };
  });
  assert.deepEqual(order, ["base1", "head1", "base2", "head2", "base3", "head3", "base4", "head4", "base5", "head5"]);
  assert.deepEqual(r.base.exit_ms, [21, 22, 23, 24, 25]);
  assert.deepEqual(r.head.exit_ms, [31, 32, 33, 34, 35]);
});

test("the payload holds every run, the machine, and a busy reason", () => {
  const about = { machine: "owner-1", commit: "a".repeat(40), night: "2026-12-21", cpu_model: "AMD Ryzen 7 7840U", token_expires: "2027-06-01 12:00:00 UTC" };
  const p = nightPayload(about, { exit_ms: [20, 21, 22, 20, 21] }, undefined);
  assert.deepEqual(p, { schema: 1, ...about, valid: true, metrics: { exit_ms: { runs: [20, 21, 22, 20, 21] } } });
  assert.deepEqual(nightPayload(about, { exit_ms: [20] }, "busy-load"), { schema: 1, ...about, valid: false, reason: "busy-load", metrics: { exit_ms: { runs: [20] } } });
  // A noisy metric is no longer a reason: ingest leaves it out, and the night stays valid.
  assert.equal(nightPayload(about, { exit_ms: [20, 30, 21] }, undefined).valid, true);
  const rerun = { base_commit: "b".repeat(40), base: { exit_ms: [20] }, head: { exit_ms: [30] } };
  assert.deepEqual(nightPayload(about, { exit_ms: [30] }, undefined, rerun).rerun, { base_commit: "b".repeat(40), base: { exit_ms: { runs: [20] } }, head: { exit_ms: { runs: [30] } } });
});

test("the token's expiry is read from GitHub's response header, and the dispatch sends three inputs on main", () => {
  assert.equal(tokenExpiry("HTTP/2.0 200 OK\r\nGithub-Authentication-Token-Expiration: 2027-06-01 12:00:00 UTC\r\nX-Other: 1\r\n\r\n{}"), "2027-06-01 12:00:00 UTC");
  assert.equal(tokenExpiry("HTTP/2.0 200 OK\r\n\r\n{}"), undefined);
  assert.deepEqual(dispatchArgs("o/r", { night: "{}", signature: "-----BEGIN SSH SIGNATURE-----", machine: "owner-1" }), [
    "api",
    "--method",
    "POST",
    "repos/o/r/actions/workflows/perf-ingest.yml/dispatches",
    "-f",
    "ref=main",
    "-f",
    "inputs[night]={}",
    "-f",
    "inputs[signature]=-----BEGIN SSH SIGNATURE-----",
    "-f",
    "inputs[machine]=owner-1",
  ]);
});

test("the job reaches the measurements only through perf.ts run, which turns them and their clock on", () => {
  const m = measureSpawn("/w", 5, { PATH: "/bin" });
  assert.deepEqual(m.args.slice(-6), ["--", "node", "scripts/perf.ts", "run", "--runs", "5"]);
  // The job never sets EARFUL_PERF itself, nor runs the perf binary or cargo directly.
  assert.equal(m.options.env.EARFUL_PERF, undefined);
  for (const file of ["./perf-nightly.ts", "./perf/nightly.sh"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(text, /\bcargo\b|--test perf|EARFUL_PERF=/, file);
  }
});
