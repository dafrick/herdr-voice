// The owner's machine's nightly job (nightly-performance design 10, 11; task 3.4): its inputs, the commit it picks,
// the busy checks against fake /proc and /sys files, the interleaved re-run, the payload, and the dispatch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";
import { busyReason, dispatchArgs, interleave, nightPayload, pickCommit, procSampler, tokenExpiry } from "./perf-nightly.ts";

const script = new URL("./perf/nightly.sh", import.meta.url).pathname;

/** Runs nightly.sh with only `env` (and PATH), with a fake `nix` that prints what it would run. */
function nightly(env: Record<string, string>) {
  const bin = makeTree({ nix: '#!/bin/sh\necho "nix $*"\n', git: '#!/bin/sh\necho "git $*"\n' });
  spawnSync("chmod", ["+x", join(bin, "nix"), join(bin, "git")]);
  return spawnSync("sh", [script], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin:${process.env.PATH}`, ...env } });
}

test("nightly.sh fails naming each missing input, and reads the token from the systemd credential or a file", () => {
  const files = makeTree({ "creds/token": "t0ken\n", "token": "t0ken\n", "key": "k", "repo/.git/HEAD": "ref\n" });
  const all = { CREDENTIALS_DIRECTORY: join(files, "creds"), EARFUL_PERF_SIGN_KEY: join(files, "key"), EARFUL_PERF_MACHINE: "owner-1", EARFUL_PERF_REPO: join(files, "repo") };
  const ok = nightly(all);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^git checkout --quiet --detach FETCH_HEAD$/m);
  assert.match(ok.stdout, /^nix develop .* -c node scripts\/perf-nightly\.ts$/m);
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

test("the commit is main's newest whose required check succeeded", async () => {
  const checks: Record<string, string[]> = { c3: ["failure"], c2: ["success"], c1: ["success"] };
  const get = (path: string) => {
    const sha = path.match(/commits\/(\w+)\/check-runs\?check_name=required/)?.[1];
    return { check_runs: (checks[sha ?? ""] ?? []).map((conclusion) => ({ conclusion })) };
  };
  assert.equal(await pickCommit(get, "o/r", ["c4", "c3", "c2", "c1"]), "c2");
  assert.equal(await pickCommit(get, "o/r", ["c4", "c3"]), undefined);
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

test("the payload holds every run, the machine, and a busy or spread reason", () => {
  const about = { machine: "owner-1", commit: "a".repeat(40), night: "2026-12-21", cpu_model: "AMD Ryzen 7 7840U", token_expires: "2027-06-01 12:00:00 UTC" };
  const p = nightPayload(about, { exit_ms: [20, 21, 22, 20, 21] }, undefined);
  assert.deepEqual(p, { schema: 1, ...about, valid: true, metrics: { exit_ms: { runs: [20, 21, 22, 20, 21] } } });
  assert.deepEqual(nightPayload(about, { exit_ms: [20] }, "busy-load"), { schema: 1, ...about, valid: false, reason: "busy-load", metrics: { exit_ms: { runs: [20] } } });
  assert.equal(nightPayload(about, { exit_ms: [20, 30, 21] }, undefined).reason, "spread");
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
