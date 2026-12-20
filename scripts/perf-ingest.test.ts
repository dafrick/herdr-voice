// What perf-ingest.yml accepts from a machine (nightly-performance design 10a, task 3.4): each refusal names only its
// enum reason, with a real ssh-keygen signature and the committed schema.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingest, validate } from "./perf-ingest.ts";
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
const ctx = (over: Partial<IngestContext> = {}): IngestContext => ({
  actor: "dafrick",
  owner: "dafrick",
  ref: "refs/heads/main",
  allowedSigners: allowed,
  machines: ["owner-1"],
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
  assert.deepEqual(send(good, { machines: ["owner-1", "owner-2"] }, undefined, "owner-2"), { refused: "schema" });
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

test("the validator refuses a schema keyword it does not implement, so the schema cannot silently mean more", () => {
  assert.throws(() => validate({ type: "string", format: "date" }, "x"), /format/);
  assert.equal(validate({ type: "number", maximum: 3 }, 4), false);
  assert.equal(validate({ $defs: { n: { type: "number" } }, $ref: "#/$defs/n" }, 4), true);
});
