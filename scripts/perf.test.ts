import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";
import { repoRoot } from "./lib/repo.ts";
import { readModels } from "./model-cache.ts";
import { checkRuns, gpuProbe, hasRenderNode, measured, missingModels, perfModels, readMetrics, runCount } from "./perf.ts";

const metrics = readMetrics();
const line = (metric: string, value: number, unit = "ms") => JSON.stringify({ metric, value, unit });
const testMode = metrics.filter((m) => m.needs === "test-mode");
/** A run that records every test-mode metric, each at a value in bounds. */
const good = testMode.map((m) => line(m.name, m.name === "start_to_recording_ms" ? 250 : 1, m.unit)).join("\n");

test("runs that each record the same metrics once pass, and give the samples per metric", () => {
  const { problems, samples } = checkRuns([good, good.replace("250", "260")], metrics);
  assert.deepEqual(problems, []);
  assert.deepEqual(samples.start_to_recording_ms, [250, 260]);
});

test("an unknown metric, a wrong unit, a value out of bounds and a line that is not JSON are refused", () => {
  const bad = [line("state_publish_msec", 1), line("rtf.tiny", 1, "ms"), line("rtf.base", 101, "ratio"), "{not json", JSON.stringify({ metric: "cpu_calibration_ms", value: null, unit: "ms" })].join("\n");
  assert.deepEqual(checkRuns([bad], metrics, []).problems, [
    "run 1, line 1: state_publish_msec is not in metrics.json",
    "run 1, line 2: rtf.tiny is in ratio, not ms",
    "run 1, line 3: rtf.base = 101 is outside 0..100",
    "run 1, line 4: not a JSON line",
    "run 1, line 5: cpu_calibration_ms has no finite value",
  ]);
});

test("a metric recorded twice in a run, a run that is empty, and runs that differ are refused", () => {
  const twice = `${good}\n${line("state_publish_ms", 0.4)}`;
  const more = `${good}\n${line("rtf.tiny", 0.2, "ratio")}`;
  assert.deepEqual(checkRuns([twice, "", more], metrics).problems, [
    `run 1, line ${testMode.length + 1}: state_publish_ms is recorded twice`,
    "run 2: no metric recorded",
    "run 3: records rtf.tiny, which the first run did not",
  ]);
});

test("a run count is 1 to 5, as a night holds at most 5 runs; 5 by default", () => {
  assert.equal(runCount(["run"]), 5);
  assert.equal(runCount(["run", "--runs", "2"]), 2);
  for (const bad of [["run", "--runs", "6"], ["run", "--runs", "0"], ["run", "--runs"], ["run", "--runs", "2.5"], ["run", "-n", "2"], ["go"]]) {
    assert.equal(runCount(bad), undefined, bad.join(" "));
  }
});

test("a run that lacks a metric its build can measure fails with the metric's name", () => {
  const without = good.split("\n").filter((l) => !l.includes('"exit_ms"') && !l.includes('"cancel_ms.download"')).join("\n");
  assert.deepEqual(checkRuns([good, without], metrics).problems, ["run 2: cancel_ms.download, exit_ms not recorded"]);
});

test("the test-mode build measures every metric that needs nothing more", () => {
  assert.deepEqual(testMode.map((m) => m.name).sort(), [
    "cancel_ms.download", "cancel_ms.recording", "cancel_ms.transcribing", "cpu_calibration_ms", "device_level_rate_hz",
    "exit_ms", "ipc_ms.5min", "level_rate_hz", "level_stop_ms", "service_start_ms", "start_to_recording_ms", "state_burst_late_ms",
    "state_publish_ms", "stop_to_transcribing_ms",
  ]);
  assert.ok(metrics.every((m) => ["test-mode", "worker", "model", "gpu", "release"].includes(m.needs)));
});

test("the models a perf run needs are listed for the model cache, and a missing one is named", () => {
  const listed = readModels(join(repoRoot, "modules/earful/tests/models/models.json")).map((m) => m.name);
  for (const name of perfModels) assert.ok(listed.includes(name), `${name} is not in tests/models/models.json`);
  const dir = makeTree({});
  writeFileSync(join(dir, perfModels[0]), "");
  assert.deepEqual(missingModels(dir), perfModels.slice(1));
  assert.deepEqual(missingModels(join(dir, "none")), perfModels);
});

test("a run with the models must record the model metrics too", () => {
  const { problems } = checkRuns([good], metrics, ["test-mode", "model"]);
  const model = metrics.filter((m) => m.needs === "model").map((m) => m.name).sort();
  assert.deepEqual(problems, [`run 1: ${model.join(", ")} not recorded`]);
});

test("the worker's metrics (isolate-speech-engine design 14) are listed, with their budgets", () => {
  const byName = new Map(metrics.map((m) => [m.name, m]));
  const want: [string, string, { max: number } | undefined][] = [
    ["worker_start_ms.cpu", "worker", { max: 100 }],
    ["worker_start_ms.vulkan", "gpu", undefined],
    ["worker_restart_ms", "model", undefined],
    ["ipc_ms.5min", "test-mode", { max: 50 }],
    ["stop_to_text_ms.base.vulkan.cold", "gpu", undefined],
  ];
  for (const [name, needs, budget] of want) {
    const m = byName.get(name);
    assert.ok(m, `${name} is not in metrics.json`);
    assert.equal(m.unit, "ms", name);
    assert.equal(m.needs, needs, name);
    assert.deepEqual(m.budget, budget, name);
  }
});

test("a machine with a GPU render node is probed for a GPU; one without is not", () => {
  const gpu = makeTree({ "renderD128": "", "card0": "" });
  const none = makeTree({ "card0": "" });
  assert.equal(hasRenderNode(gpu), true);
  assert.equal(hasRenderNode(none), false);
  assert.equal(hasRenderNode(join(none, "missing")), false);
  assert.deepEqual(measured(true), ["test-mode", "worker", "model", "gpu"]);
  assert.deepEqual(measured(false), ["test-mode", "worker", "model"]);
});

test("a run on a GPU machine must record the GPU metrics", () => {
  const { problems } = checkRuns([good], metrics, ["test-mode", "gpu"]);
  const gpu = metrics.filter((m) => m.needs === "gpu").map((m) => m.name).sort();
  assert.deepEqual(gpu, ["rtf.base.vulkan", "stop_to_text_ms.base.vulkan", "stop_to_text_ms.base.vulkan.cold", "worker_start_ms.vulkan"]);
  assert.deepEqual(problems, [`run 1: ${gpu.join(", ")} not recorded`]);
});

test("the GPU metrics are measured only when the Vulkan worker's probe found a GPU, and the reason is kept when not", () => {
  assert.deepEqual(gpuProbe("yes: Intel(R) HD Graphics P630 (KBL GT2)\n"), { gpu: true, why: "Intel(R) HD Graphics P630 (KBL GT2)" });
  assert.deepEqual(gpuProbe("no: no GPU the service would use, only: llvmpipe (LLVM 21.1.8, 256 bits)"), { gpu: false, why: "no GPU the service would use, only: llvmpipe (LLVM 21.1.8, 256 bits)" });
  assert.deepEqual(gpuProbe(""), { gpu: false, why: "the probe gave no answer" });
  assert.deepEqual(gpuProbe("maybe"), { gpu: false, why: "the probe gave no answer" });
});

test("a run measures the release worker's own metrics as always as the test-mode ones", () => {
  const worker = metrics.filter((m) => m.needs === "worker").map((m) => m.name).sort();
  assert.deepEqual(worker, ["worker_start_ms.cpu"]);
  const { problems } = checkRuns([good], metrics, ["test-mode", "worker"]);
  assert.deepEqual(problems, ["run 1: worker_start_ms.cpu not recorded"]);
});
