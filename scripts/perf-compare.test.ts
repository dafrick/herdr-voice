// The comparison of nightly-performance design 8, with fixture histories (task 3.1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assess, readReferenceBlock, referenceBlock } from "./perf.ts";
import type { Metric, Night } from "./perf.ts";

const time = { name: "exit_ms", unit: "ms", max: 600000, better: "lower", kind: "time", budget: { max: 1000 } } as Metric;
const rate = { name: "level_rate_hz", unit: "hz", max: 1000, better: "higher", kind: "rate", budget: { min: 8, max: 12 } } as Metric;
const calibration = { name: "cpu_calibration_ms", unit: "ms", max: 600000, better: "lower", kind: "calibration" } as Metric;

/** Night `n` of December 2026 on the owner's machine, with `value` for every metric used here. */
function night(n: number, value: number, extra: Partial<Night> = {}): Night {
  return {
    source: "owner-1",
    cpu_model: "AMD Ryzen 7 7840U",
    night: `2026-12-${String(n).padStart(2, "0")}`,
    commit: String(n).padStart(40, "a"),
    valid: true,
    metrics: { exit_ms: value, level_rate_hz: value, cpu_calibration_ms: value },
    ...extra,
  };
}

/** `count` steady nights from the 1st, all at `value`. */
const steady = (count: number, value = 100) => Array.from({ length: count }, (_, i) => night(i + 1, value));

test("before 5 good nights only the spec budget is checked", () => {
  const nights = [...steady(4), night(5, 900)];
  const a = assess(time, nights, {});
  assert.equal(a.reference, undefined);
  assert.equal(a.status, "ok");
  const over = assess(time, [...steady(4), night(5, 1200)], {});
  assert.equal(over.status, "suspect");
  assert.deepEqual(over.why, ["budget"]);
});

test("the reference is the median of the last 14 good, valid nights of the last 60 days", () => {
  // Nights 1 to 10 at 95 and 11 to 20 at 104 (within tolerance): the last 14 are four at 95 and ten at 104.
  const nights = Array.from({ length: 20 }, (_, i) => night(i + 1, i < 10 ? 95 : 104));
  assert.equal(assess(time, [...nights, night(21, 104)], {}).reference, 104);
  // September is more than 60 days before December 21: those five nights do not make a reference.
  const old = Array.from({ length: 5 }, (_, i) => ({ ...night(1, 100), night: `2026-09-${String(i + 1).padStart(2, "0")}` }));
  assert.equal(assess(time, [...old, ...steady(4), night(21, 100)], {}).reference, undefined);
});

test("a GitHub night is compared only with GitHub nights on the same CPU model", () => {
  const gh = (n: number, value: number, cpu: string) => ({ ...night(n, value), source: "github", cpu_model: cpu });
  const history = [...Array.from({ length: 6 }, (_, i) => gh(i + 1, 100, "Intel Xeon 8370C")), ...Array.from({ length: 6 }, (_, i) => gh(i + 7, 300, "AMD EPYC 7763"))];
  assert.equal(assess(time, [...history, gh(13, 300, "AMD EPYC 7763")], {}).reference, 300);
  assert.equal(assess(time, [...history, gh(13, 300, "Intel Xeon 8370C")], {}).status, "suspect");
  // Another source's nights never count.
  assert.equal(assess(time, [...steady(6), gh(7, 100, "AMD EPYC 7763")], {}).reference, undefined);
});

test("one suspect night is only suspect; a second consecutive one confirms it", () => {
  const one = assess(time, [...steady(10), night(11, 130)], {});
  assert.equal(one.status, "suspect");
  assert.deepEqual(one.why, ["reference"]);
  assert.ok(Math.abs((one.change ?? 0) - 0.3) < 1e-9);
  const two = assess(time, [...steady(10), night(11, 130), night(12, 125)], {});
  assert.equal(two.status, "confirmed");
  assert.equal(two.reference, 100);
});

test("an invalid or missing night in between neither confirms nor resets", () => {
  const invalid = night(12, 500, { valid: false, reason: "busy-load" });
  assert.equal(assess(time, [...steady(10), night(11, 130), invalid, night(13, 130)], {}).status, "confirmed");
  // Day 12 is missing altogether: the 11th and the 13th are still consecutive valid nights.
  assert.equal(assess(time, [...steady(10), night(11, 130), night(13, 130)], {}).status, "confirmed");
  // An invalid night alone is never suspect.
  assert.equal(assess(time, [...steady(10), invalid], {}).status, "invalid");
});

test("a same-night re-run confirms when it is slower again, and clears the night when it is not", () => {
  const confirmed = night(11, 130, { rerun: { base: { exit_ms: 100 }, head: { exit_ms: 131 } } });
  assert.equal(assess(time, [...steady(10), confirmed], {}).status, "confirmed");
  const cleared = night(11, 130, { rerun: { base: { exit_ms: 100 }, head: { exit_ms: 102 } } });
  const a = assess(time, [...steady(10), cleared], {});
  assert.equal(a.status, "ok");
  // A cleared night does not count towards the next one.
  assert.equal(assess(time, [...steady(10), cleared, night(12, 130)], {}).status, "suspect");
});

test("a change under the floor is not suspect, however large in percent", () => {
  // 1 ms to 4 ms is +300%, but under the 5 ms floor for times.
  assert.equal(assess(time, [...steady(10, 1), night(11, 4)], {}).status, "ok");
  assert.equal(assess(time, [...steady(10, 1), night(11, 7)], {}).status, "suspect");
});

test("a broken budget is suspect even within tolerance, and higher is better for rates", () => {
  assert.equal(assess(time, [...steady(10, 990), night(11, 1001)], {}).status, "suspect");
  assert.deepEqual(assess(rate, [...steady(10, 10), night(11, 10.5)], {}).status, "ok");
  const slow = assess(rate, [...steady(10, 10), night(11, 7.5)], {});
  assert.equal(slow.status, "suspect");
  assert.deepEqual(slow.why, ["reference", "budget"]);
});

test("the calibration describes the machine and is never a regression", () => {
  assert.equal(assess(calibration, [...steady(10), night(11, 900)], {}).status, "info");
});

test("an open issue's frozen reference is read from its body, and a hand-edited block counts as missing", () => {
  const block = referenceBlock("exit_ms", 100, "2026-12-11");
  const body = `Performance regressed.\n\n${block}\n`;
  assert.deepEqual(readReferenceBlock(body, "exit_ms"), { reference: 100, since: "2026-12-11" });
  assert.equal(readReferenceBlock(body.replace('"reference":100', '"reference":130'), "exit_ms"), "tampered");
  assert.equal(readReferenceBlock("no block here", "exit_ms"), "missing");
  assert.equal(readReferenceBlock(body, "level_rate_hz"), "missing");
  // The nights the reference came from have expired: only the frozen one decides.
  const a = assess(time, [night(20, 130)], { frozen: 100 });
  assert.equal(a.status, "regressed");
  assert.equal(a.reference, 100);
});

test("a regression recovers after two consecutive valid nights within tolerance of its frozen reference", () => {
  const frozen = { frozen: 100 };
  assert.equal(assess(time, [night(20, 130), night(21, 105)], frozen).status, "regressed");
  assert.equal(assess(time, [night(20, 130), night(21, 105), night(22, 500, { valid: false }), night(23, 104)], frozen).status, "recovered");
  assert.equal(assess(time, [night(21, 105), night(22, 130), night(23, 104)], frozen).status, "regressed");
});

test("after a person closes the issue, the reference starts again from the nights after the close", () => {
  // The new numbers are accepted: before 5 nights after the close there is no reference, then they are it.
  const accepted = [...steady(10), ...Array.from({ length: 4 }, (_, i) => night(12 + i, 130))];
  assert.equal(assess(time, [...accepted, night(16, 130)], { since: "2026-12-11" }).reference, undefined);
  const later = [...accepted, night(16, 130), night(17, 130)];
  const a = assess(time, later, { since: "2026-12-11" });
  assert.equal(a.reference, 130);
  assert.equal(a.status, "ok");
});
