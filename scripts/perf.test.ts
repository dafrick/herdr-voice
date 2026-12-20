import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRuns, readMetrics, runCount } from "./perf.ts";

const metrics = readMetrics();
const line = (metric: string, value: number, unit = "ms") => JSON.stringify({ metric, value, unit });
const good = [line("state_publish_ms", 0.3), line("start_to_recording_ms", 250), line("cpu_calibration_ms", 420)].join("\n");

test("runs that each record the same metrics once pass, and give the samples per metric", () => {
  const { problems, samples } = checkRuns([good, good.replace("250", "260")], metrics);
  assert.deepEqual(problems, []);
  assert.deepEqual(samples.start_to_recording_ms, [250, 260]);
});

test("an unknown metric, a wrong unit, a value out of bounds and a line that is not JSON are refused", () => {
  const bad = [line("state_publish_msec", 1), line("rtf.tiny", 1, "ms"), line("rtf.base", 101, "ratio"), "{not json", JSON.stringify({ metric: "cpu_calibration_ms", value: null, unit: "ms" })].join("\n");
  assert.deepEqual(checkRuns([bad], metrics).problems, [
    "run 1, line 1: state_publish_msec is not in metrics.json",
    "run 1, line 2: rtf.tiny is in ratio, not ms",
    "run 1, line 3: rtf.base = 101 is outside 0..100",
    "run 1, line 4: not a JSON line",
    "run 1, line 5: cpu_calibration_ms has no finite value",
  ]);
});

test("a metric recorded twice in a run, a run that is empty, and runs that differ are refused", () => {
  const twice = `${good}\n${line("state_publish_ms", 0.4)}`;
  const fewer = [line("state_publish_ms", 0.3), line("cpu_calibration_ms", 420)].join("\n");
  assert.deepEqual(checkRuns([twice, "", fewer, good], metrics).problems, [
    "run 1, line 4: state_publish_ms is recorded twice",
    "run 2: no metric recorded",
    "run 3: records cpu_calibration_ms, state_publish_ms, not the first run's cpu_calibration_ms, start_to_recording_ms, state_publish_ms",
  ]);
});

test("a run count is 1 to 5, as a night holds at most 5 runs; 5 by default", () => {
  assert.equal(runCount(["run"]), 5);
  assert.equal(runCount(["run", "--runs", "2"]), 2);
  for (const bad of [["run", "--runs", "6"], ["run", "--runs", "0"], ["run", "--runs"], ["run", "--runs", "2.5"], ["run", "-n", "2"], ["go"]]) {
    assert.equal(runCount(bad), undefined, bad.join(" "));
  }
});
