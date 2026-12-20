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

test("an open issue's frozen reference is read from the workflow's block in its body", () => {
  const frozen = { metric: "exit_ms", reference: 100, nights: ["2026-12-01", "2026-12-02"], began: "2026-12-11" };
  const block = referenceBlock(frozen);
  // The block of design 10a: a fenced block that starts `perf-reference v1`, the canonical JSON, and its SHA-256.
  assert.match(block, /^```perf-reference v1\n\{"began":"2026-12-11","metric":"exit_ms","nights":\["2026-12-01","2026-12-02"\],"reference":100\}\nsha256:[0-9a-f]{64}\n```$/);
  const body = `Performance regressed.\n\n${block}\n`;
  assert.deepEqual(readReferenceBlock(body, "exit_ms"), frozen);
  assert.equal(readReferenceBlock("no block here", "exit_ms"), "missing");
  // The nights the reference came from have expired: only the frozen one decides.
  const a = assess(time, [night(20, 130)], { frozen: 100 });
  assert.equal(a.status, "regressed");
  assert.equal(a.reference, 100);
});

test("a body saved by the web editor, with CRLF line endings, still reads", () => {
  const frozen = { metric: "exit_ms", reference: 100, nights: ["2026-12-01"], began: "2026-12-11" };
  const body = `A note from a maintainer.\n\n${referenceBlock(frozen)}\n`.replace(/\n/g, "\r\n");
  assert.deepEqual(readReferenceBlock(body, "exit_ms"), frozen);
});

test("an edited block is reported as tampered, whatever was edited (it detects accidental edits, not forgery)", () => {
  const block = referenceBlock({ metric: "exit_ms", reference: 100, nights: ["2026-12-01"], began: "2026-12-11" });
  const tampered = (body: string) => assert.equal(readReferenceBlock(body, "exit_ms"), "tampered", body);
  tampered(block.replace('"reference":100', '"reference":130'));
  tampered(block.replace('"metric":"exit_ms"', '"metric":"level_rate_hz"'));
  tampered(block.replace(/sha256:([0-9a-f]{64})/, "sha256:abc"));
  tampered(block.replace('{"began"', '{ "began"'));
  tampered(block.replace("perf-reference v1", "perf-reference v2"));
  // A second block for the metric, say one pasted above the real one, makes neither count.
  tampered(`${referenceBlock({ metric: "exit_ms", reference: 130, nights: [], began: "2026-12-11" })}\n${block}`);
  // A recomputed hash passes: the hash is unkeyed. Who can edit the body is the trust boundary (design 10a).
  const forged = referenceBlock({ metric: "exit_ms", reference: 130, nights: ["2026-12-01"], began: "2026-12-11" });
  assert.equal((readReferenceBlock(forged, "exit_ms") as { reference: number }).reference, 130);
});

test("a regression confirmed on its budget alone freezes no reference, and recovers once within the budget", () => {
  const a = assess(time, [...steady(3), night(4, 1200), night(5, 1300)], {});
  assert.equal(a.status, "confirmed");
  assert.equal(a.reference, undefined);
  assert.deepEqual(a.why, ["budget"]);
  const block = referenceBlock({ metric: "exit_ms", reference: null, nights: [], began: "2026-12-04" });
  assert.equal((readReferenceBlock(block, "exit_ms") as { reference: null }).reference, null);
  assert.equal(assess(time, [night(6, 1300)], { frozen: null }).status, "regressed");
  assert.equal(assess(time, [night(6, 900), night(7, 950)], { frozen: null }).status, "recovered");
  // Closing the issue does not accept a broken budget: the next two nights confirm it again.
  assert.equal(assess(time, [...steady(5), night(6, 1300), night(7, 1300)], { since: "2026-12-05" }).status, "confirmed");
});

test("a step up never enters the reference while the nights before it are kept, even after 60 days", () => {
  // 20 nights at 100 in October, then 130 every night for 70 days with no issue (as on GitHub).
  const date = (i: number) => new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10);
  const history = Array.from({ length: 90 }, (_, i) => ({ ...night(1, i < 20 ? 100 : 130), night: date(i) }));
  const a = assess(time, history, {});
  assert.equal(a.status, "confirmed");
  assert.equal(a.reference, 100);
  // Once even those nights are gone (artifacts last 90 days), the step up is all there is.
  assert.equal(assess(time, history.slice(20), {}).status, "ok");
});

test("a re-run that lacks the metric neither confirms nor clears the night", () => {
  const lacking = night(11, 130, { rerun: { base: {}, head: { exit_ms: 131 } } });
  const a = assess(time, [...steady(10), lacking], {});
  assert.equal(a.status, "suspect");
  assert.equal(assess(time, [...steady(10), lacking, night(12, 130)], {}).status, "confirmed");
});

test("a clearing re-run overrides two consecutive suspect nights", () => {
  const cleared = night(12, 130, { rerun: { base: { exit_ms: 100 }, head: { exit_ms: 101 } } });
  assert.equal(assess(time, [...steady(10), night(11, 130), cleared], {}).status, "ok");
});

test("a close on tonight's date counts tonight among the nights after it, so tonight is always assessed", () => {
  const a = assess(time, [...steady(10, 130), night(11, 130)], { since: "2026-12-11" });
  assert.equal(a.status, "ok");
  assert.equal(a.tonight, 130);
  assert.equal(a.reference, undefined);
  assert.equal(assess(time, [...steady(10), night(11, 1300)], { since: "2026-12-11" }).status, "suspect");
});

test("tonight's non-finite or negative value fails loudly; an earlier one skips that night and names it", () => {
  assert.throws(() => assess(time, [...steady(10), night(11, Number.NaN)], {}), /exit_ms is NaN on 2026-12-11/);
  assert.throws(() => assess(time, [...steady(10), night(11, -1)], {}), /exit_ms is -1 on 2026-12-11/);
  assert.throws(() => assess(time, [...steady(10), night(11, 100, { rerun: { base: { exit_ms: Number.NaN }, head: { exit_ms: 100 } } })], {}), /re-run/);
  // One bad artifact in the history must not break the metric for the 90 days it is kept.
  const history = [night(1, Number.POSITIVE_INFINITY), ...steady(10).slice(1), night(11, 100, { rerun: { base: { exit_ms: -3 }, head: { exit_ms: 100 } } })];
  const a = assess(time, [...history, night(12, 100)], {});
  assert.equal(a.status, "ok");
  assert.equal(a.reference, 100);
  assert.deepEqual(a.skipped, ["2026-12-01: exit_ms is Infinity", "2026-12-11: exit_ms is -3 in the re-run"]);
  assert.equal(assess(time, [...steady(10), night(11, 100)], {}).skipped, undefined);
});

test("zero is a value, and a zero reference gives no change", () => {
  // state_burst_late_ms is 0 when nothing was late: the floor alone decides.
  const zero = assess(time, [...steady(10, 0), night(11, 4)], {});
  assert.equal(zero.reference, 0);
  assert.equal(zero.change, undefined);
  assert.equal(zero.status, "ok");
  assert.equal(assess(time, [...steady(10, 0), night(11, 6)], {}).status, "suspect");
});

test("the window is the 60 days before tonight, both ends included", () => {
  const at = (date: string, value = 100) => ({ ...night(1, value), night: date });
  // October 22 is 60 days before December 21, October 21 is 61.
  const five = (from: number) => Array.from({ length: 5 }, (_, i) => at(`2026-10-${from + i}`));
  assert.equal(assess(time, [...five(22), at("2026-12-21")], {}).nights?.length, 5);
  assert.equal(assess(time, [at("2026-10-21"), ...five(22).slice(1), at("2026-12-21")], {}).nights?.length, undefined);
});

test("an even count takes the mean of the two middle nights, and ratios have their own tolerance", () => {
  const nights = [100, 102, 104, 106, 108, 110].map((v, i) => night(i + 1, v));
  const a = assess(time, [...nights, night(7, 105)], {});
  assert.equal(a.reference, 105);
  assert.deepEqual(a.nights, ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"]);
  const rtf = { name: "rtf.tiny", unit: "", max: 100, better: "lower", kind: "ratio" } as Metric;
  const r = (n: number, v: number) => ({ ...night(n, 0), metrics: { "rtf.tiny": v } });
  const base = (v: number) => Array.from({ length: 6 }, (_, i) => r(i + 1, v));
  // At 0.2 the 10% decides: 0.215 is within, 0.225 is not.
  assert.equal(assess(rtf, [...base(0.2), r(7, 0.215)], {}).status, "ok");
  assert.equal(assess(rtf, [...base(0.2), r(7, 0.225)], {}).status, "suspect");
  // At 0.05 the 0.01 floor decides: +18% is within.
  assert.equal(assess(rtf, [...base(0.05), r(7, 0.059)], {}).status, "ok");
  assert.equal(assess(rtf, [...base(0.05), r(7, 0.061)], {}).status, "suspect");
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
  // The close was on the 11th: night 11 counts as after it (it was measured before the close, and accepted by it).
  const a = assess(time, later, { since: "2026-12-11" });
  assert.equal(a.reference, 130);
  assert.equal(a.status, "ok");
});
