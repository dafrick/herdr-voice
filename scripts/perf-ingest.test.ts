// What perf-ingest.yml accepts from a machine (nightly-performance design 10a, task 3.4): each refusal names only its
// enum reason, with a real ssh-keygen signature and the committed schema.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAllowedSigners, ingest, passedOnMain, validate } from "./perf-ingest.ts";
import type { Machine } from "./perf-report.ts";
import type { IngestContext } from "./perf-ingest.ts";
import { readMetrics } from "./perf.ts";

const dir = mkdtempSync(join(tmpdir(), "perf-ingest-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

function key(name: string): string {
  const path = join(dir, name);
  const r = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return path;
}
const machineKey = key("owner-1");
const otherKey = key("other");
const allowed = join(dir, "allowed_signers");
writeFileSync(allowed, `owner-1 namespaces="herdr-voice-perf" ${readFileSync(`${machineKey}.pub`, "utf8")}`);

function sign(payload: string, keyPath = machineKey, namespace = "herdr-voice-perf"): string {
  const file = join(dir, `payload-${Math.random()}`);
  writeFileSync(file, payload);
  const r = spawnSync("ssh-keygen", ["-Y", "sign", "-q", "-f", keyPath, "-n", namespace, file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(`${file}.sig`, "utf8");
}

const commit = "a".repeat(40);
const good = {
  schema: 1,
  machine: "owner-1",
  commit,
  night: "2026-12-21",
  valid: true,
  cpu_model: "AMD Ryzen 7 7840U",
  metrics: { exit_ms: { runs: [20, 22, 21, 23, 20] }, "rtf.tiny": { runs: [0.11, 0.12, 0.1, 0.11, 0.11] } },
};
const metrics = readMetrics();
const owner1: Machine = { id: "owner-1", window_utc: "02:30-04:00", since: "2026-12-01" };
const owner2: Machine = { ...owner1, id: "owner-2" };
const ctx = (over: Partial<IngestContext> = {}): IngestContext => ({
  actor: "dafrick",
  owner: "dafrick",
  ref: "refs/heads/main",
  attempt: "1",
  now: new Date("2026-12-21T04:10:00Z"),
  allowedSigners: allowed,
  machines: [owner1],
  stored: [],
  metrics,
  onMain: () => true,
  passed: () => true,
  ...over,
});
const send = (payload: unknown, over: Partial<IngestContext> = {}, signature?: string, machine = "owner-1") => {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return ingest({ night: text, signature: signature ?? sign(text), machine }, ctx(over));
};

test("a signed, valid night from main is accepted, with its medians taken on arrival", () => {
  const r = send(good);
  assert.ok("night" in r, JSON.stringify(r));
  assert.equal(r.night.source, "owner-1");
  assert.deepEqual(r.night.metrics, { exit_ms: 21, "rtf.tiny": 0.11 });
  assert.deepEqual(r.night.runs.exit_ms, [20, 22, 21, 23, 20]);
});

test("another actor or another ref is refused before anything is read", () => {
  assert.deepEqual(send(good, { actor: "someone" }), { refused: "actor" });
  assert.deepEqual(send(good, { ref: "refs/heads/feature" }), { refused: "ref" });
});

test("a bad, missing or foreign signature is refused", () => {
  const text = JSON.stringify(good);
  assert.deepEqual(send(text, {}, sign(text, otherKey)), { refused: "signature" });
  assert.deepEqual(send(text, {}, ""), { refused: "signature" });
  assert.deepEqual(send(text, {}, sign(text, machineKey, "another-namespace")), { refused: "signature" });
  assert.deepEqual(send(text, {}, sign(`${text} `)), { refused: "signature" });
  // A key not in allowed_signers: the machine id it claims has none.
  assert.deepEqual(send({ ...good, machine: "owner-2" }, {}, undefined, "owner-2"), { refused: "signature" });
});

test("anything the schema does not allow is refused as schema", () => {
  const refused = (payload: unknown, why: string) => assert.deepEqual(send(payload), { refused: "schema" }, why);
  refused({ ...good, extra: 1 }, "an extra key");
  refused({ ...good, metrics: { exit_ms: { runs: [1], median: 1 } } }, "an extra key deeper down");
  refused({ ...good, metrics: { not_a_metric: { runs: [1] } } }, "an unknown metric");
  refused(JSON.stringify(good).replace("[20,22,21,23,20]", "[20,NaN,21]"), "NaN");
  refused(JSON.stringify(good).replace("[20,22,21,23,20]", "[20,1e999,21]"), "Infinity");
  refused({ ...good, metrics: { exit_ms: { runs: [600001] } } }, "over the metric's bound");
  refused({ ...good, metrics: { "rtf.tiny": { runs: [101] } } }, "over rtf's bound of 100");
  refused({ ...good, metrics: { exit_ms: { runs: [-1] } } }, "negative");
  refused({ ...good, metrics: { exit_ms: { runs: [1, 2, 3, 4, 5, 6] } } }, "six runs");
  refused({ ...good, cpu_model: "x".repeat(65) }, "an oversize string");
  refused({ ...good, cpu_model: "::stop-commands::`x`" }, "an unsafe string");
  refused({ ...good, reason: "because" }, "a reason outside the enum");
  refused({ ...good, night: "2026-13-45" }, "not a date");
  refused({ ...good, commit: "A".repeat(40) }, "not a lowercase commit");
  refused({ ...good, schema: 2 }, "another schema version");
  refused("{not json", "not JSON");
});

test("the payload's machine must be the one that signed it and be listed in machines.json", () => {
  assert.deepEqual(send(good, { machines: [] }), { refused: "schema" });
  writeFileSync(allowed, `${readFileSync(allowed, "utf8")}owner-2 namespaces="herdr-voice-perf" ${readFileSync(`${machineKey}.pub`, "utf8")}`);
  assert.deepEqual(send(good, { machines: [owner1, owner2] }, undefined, "owner-2"), { refused: "schema" });
});

test("a commit off main, or one that did not pass required, is refused", () => {
  assert.deepEqual(send(good, { onMain: () => false }), { refused: "commit-not-on-main" });
  assert.deepEqual(send(good, { passed: () => false }), { refused: "commit-not-passed" });
  // The re-run's base commit is checked too.
  const rerun = { ...good, rerun: { base_commit: "b".repeat(40), base: { exit_ms: { runs: [20] } }, head: { exit_ms: { runs: [30] } } } };
  assert.deepEqual(send(rerun, { onMain: (c) => c === commit }), { refused: "commit-not-on-main" });
  const ok = send(rerun);
  assert.ok("night" in ok);
  assert.deepEqual(ok.night.rerun, { base: { exit_ms: 20 }, head: { exit_ms: 30 } });
});

test("inherited names are not declared properties: constructor, __proto__ and toString are extra keys", () => {
  const refused = (text: string, why: string) => assert.deepEqual(send(text), { refused: "schema" }, why);
  const text = JSON.stringify(good);
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    refused(text.replace('{"schema":1', `{"${name}":{},"schema":1`), `${name} at the top`);
    refused(text.replace('"exit_ms":{"runs"', `"exit_ms":{"${name}":"free text","runs"`), `${name} in a metric`);
    const rerun = JSON.stringify({ ...good, rerun: { base_commit: "b".repeat(40), base: { exit_ms: { runs: [20] } }, head: { exit_ms: { runs: [30] } } } });
    refused(rerun.replace('"base_commit"', `"${name}":1,"base_commit"`), `${name} in the re-run`);
  }
  // An inherited definition is no definition.
  assert.throws(() => validate({ $defs: {}, $ref: "#/$defs/constructor" }, 1), /not a local definition/);
  // A required name must be the object's own.
  assert.equal(validate({ type: "object", required: ["toString"] }, {}), false);
});

test("a night must be the machine's current or previous night, sent once, by a run's first attempt", () => {
  assert.ok("night" in send({ ...good, night: "2026-12-20" }));
  assert.deepEqual(send({ ...good, night: "2026-12-19" }), { refused: "stale" });
  assert.deepEqual(send({ ...good, night: "2026-12-22" }), { refused: "stale" });
  // A re-run of an old ingest run carries the old inputs and signature: its attempt is 2.
  assert.deepEqual(send(good, { attempt: "2" }), { refused: "stale" });
  // The same machine and night already stored, whatever the commit: a replay.
  const stored = [{ source: "owner-1", night: "2026-12-21", commit: "c".repeat(40), valid: true, metrics: {} }];
  assert.deepEqual(send(good, { stored }), { refused: "duplicate" });
  assert.ok("night" in send(good, { stored: [{ ...stored[0], night: "2026-12-20" }] }));
});

test("allowed_signers holds one literal, listed principal per line, in the perf namespace, with one key", () => {
  const key = readFileSync(`${machineKey}.pub`, "utf8").trim();
  assert.deepEqual(checkAllowedSigners(`owner-1 namespaces="herdr-voice-perf" ${key}\n`, ["owner-1"]), []);
  assert.deepEqual(checkAllowedSigners("", ["owner-1"]), []);
  const bad = (line: string, why: RegExp) => assert.match(checkAllowedSigners(`${line}\n`, ["owner-1", "owner-2"]).join("\n"), why, line);
  bad(`owner-* namespaces="herdr-voice-perf" ${key}`, /owner-\* is not a listed machine/);
  bad(`owner-1,owner-2 namespaces="herdr-voice-perf" ${key}`, /is not a listed machine/);
  bad(`owner-3 namespaces="herdr-voice-perf" ${key}`, /owner-3 is not a listed machine/);
  bad(`owner-1 ${key}`, /namespaces="herdr-voice-perf"/);
  bad(`owner-1 namespaces="herdr-voice-perf",cert-authority ${key}`, /namespaces="herdr-voice-perf"/);
  bad(`owner-1 namespaces="herdr-voice-perf" ${key} ${key}`, /one key/);
  // The committed file passes.
  assert.deepEqual(checkAllowedSigners(readFileSync(new URL("./perf/allowed_signers", import.meta.url), "utf8"), ["owner-1"]), []);
});

test("the token's expiry is kept on the stored night, as a date", () => {
  const r = send({ ...good, token_expires: "2027-01-02 12:00:00 UTC" });
  assert.ok("night" in r);
  assert.equal(r.night.token_expires, "2027-01-02 12:00:00 UTC");
  assert.deepEqual(send({ ...good, token_expires: "soon" }), { refused: "schema" });
});

test("a commit passed only when CI's workflow succeeded on a push to main, not any check named required", () => {
  const runs = (list: { event: string; head_branch: string; conclusion: string; path: string }[]) => (args: string[]) => {
    assert.match(args[1], /actions\/workflows\/ci\.yml\/runs\?head_sha=a{40}&event=push&branch=main/);
    return JSON.stringify({ workflow_runs: list.map((r) => ({ ...r, status: "completed" })) });
  };
  const ci = { event: "push", head_branch: "main", conclusion: "success", path: ".github/workflows/ci.yml" };
  assert.equal(passedOnMain(runs([ci]), "o/r", commit), true);
  assert.equal(passedOnMain(runs([{ ...ci, event: "pull_request" }]), "o/r", commit), false);
  assert.equal(passedOnMain(runs([{ ...ci, conclusion: "failure" }]), "o/r", commit), false);
  assert.equal(passedOnMain(runs([{ ...ci, path: ".github/workflows/other.yml" }]), "o/r", commit), false);
  assert.equal(passedOnMain(runs([]), "o/r", commit), false);
});

test("the validator refuses a schema keyword it does not implement, so the schema cannot silently mean more", () => {
  assert.throws(() => validate({ type: "string", format: "date" }, "x"), /format/);
  assert.throws(() => validate({ type: "integer" }, "x"), /type integer/);
  assert.throws(() => validate({ type: "null" }, null), /type null/);
  assert.equal(validate({ type: "number", maximum: 3 }, 4), false);
  assert.equal(validate({ $defs: { n: { type: "number" } }, $ref: "#/$defs/n" }, 4), true);
});
