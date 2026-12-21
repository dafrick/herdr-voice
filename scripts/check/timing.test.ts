import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { allowEntries, allowPath, findTimings, ratchet } from "./timing.ts";
import { checkMarkers } from "./suppress.ts";
import { makeTree } from "../lib/fixture.ts";

// The patterns are built from parts so that this file, which the check reads too, holds none of them itself.
const dur = "Duration::" + "from_millis(250)";
const second = "SEC" + "OND";
const recvT = "recv_" + "timeout";
const instant = "Instant::" + "now()";
const sleepCall = "sle" + "ep(";
const shellSleep = "sle" + "ep 0.5";
const setT = "set" + "Timeout(";
const dateNow = "Date." + "now()";
const marker = "// tim" + "ing:";
const dur300 = "Duration::" + "from_millis(300)";
const timeoutOpt = "time" + "out: 500";

const rustTest = "modules/m/tests/a.rs";
const found = (root: string) => findTimings(root).map((f) => `${f.file}:${f.line}: ${f.rule}`);

test("each rule fires in test code", () => {
  const root = makeTree({
    [rustTest]: [
      `let a = ${dur};`,
      `recv(&mut ws, ${second}).await;`,
      `rx.${recvT}(x);`,
      `use std::thread::sleep; ${sleepCall}x);`,
      `let t = ${instant};`,
    ].join("\n"),
    "scripts/x.test.ts": [
      "bash(`( " + shellSleep + "; exec true ) &`);",
      `await new Promise((r) => ${setT}r, 5));`,
      `const t0 = ${dateNow};`,
      `run({ ${timeoutOpt} });`,
    ].join("\n"),
  });
  assert.deepEqual(found(root), [
    `${rustTest}:1: timing.limit`,
    `${rustTest}:2: timing.limit`,
    `${rustTest}:3: timing.limit`,
    `${rustTest}:4: timing.sleep`,
    `${rustTest}:5: timing.wall-clock`,
    "scripts/x.test.ts:1: timing.sleep",
    "scripts/x.test.ts:2: timing.sleep",
    "scripts/x.test.ts:3: timing.wall-clock",
    "scripts/x.test.ts:4: timing.limit",
  ]);
});

test("only test code is read: a src file from its cfg(test) line on, test files, journeys", () => {
  const root = makeTree({
    "modules/m/src/lib.rs": `fn run() { let d = ${dur}; }\n#[cfg(test)]\nmod tests {\n    fn t() { let d = ${dur}; }\n}\n`,
    "modules/m/src/session/tests.rs": `fn t() { let d = ${dur}; }\n`,
    "scripts/tool.ts": `const t = ${dateNow};\n`,
    "modules/m/tests/journeys/a.journey.ts": `const t = ${dateNow};\n`,
    "modules/m/tests/journeys/helpers.ts": `const t = ${dateNow};\n`,
    "scripts/journeys/lib/herdr.ts": `const t = ${dateNow};\n`,
    "README.md": `${dur}\n`,
  });
  assert.deepEqual(found(root), [
    "modules/m/src/lib.rs:4: timing.limit",
    "modules/m/src/session/tests.rs:1: timing.limit",
    "modules/m/tests/journeys/a.journey.ts:1: timing.wall-clock",
    "modules/m/tests/journeys/helpers.ts:1: timing.wall-clock",
    "scripts/journeys/lib/herdr.ts:1: timing.wall-clock",
  ]);
});

test("a ceiling, a marker with a reason, a fake file and a comment pass", () => {
  const root = makeTree({
    [rustTest]: [
      `const HANG: Duration = Duration::` + `from_secs(60); ${marker} the suite's hang ceiling`,
      `recv(&mut ws, HANG).await;`,
      `let t = ${instant}; ${marker} a lower bound marked before the timer starts`,
      `${marker} the fake mic delivers in real time`,
      `${sleepCall}x);`,
      `// The tool runs ${shellSleep} and exits.`,
    ].join("\n"),
    "scripts/journeys/lib/herdr.ts": `await poll(read, done, options.timeout ?? waitMs);\n`,
    "modules/earful/crates/earful/tests/fixture_http/mod.rs": `let d = ${dur};\n`,
    "modules/herdr-voice/tests/unit/herdr-stubs.ts": `sleep: (ms) => ${setT}r, ms),\n`,
  });
  assert.deepEqual(found(root), []);
});

test("in tests/perf only measure.rs reads the clock: elsewhere a marker does not pass it", () => {
  const perf = "modules/earful/tests/perf";
  const root = makeTree({
    [`${perf}/measure.rs`]: `pub fn now() -> Instant {\n    ${instant} ${marker} what a measurement measures\n}\n`,
    [`${perf}/models.rs`]: [
      `let t = ${instant}; ${marker} a helper of its own`,
      `${marker} marked above`,
      `let u = std::time::${instant};`,
      `use std::time::${"Inst" + "ant as Clock"}; let v = ${"Clock::" + "now()"}; ${marker} an alias`,
      `let w = started${".elap" + "sed()"}; ${marker} elapsed too`,
      `let ok = now(); // the guarded clock`,
    ].join("\n"),
  });
  assert.deepEqual(found(root), [`${perf}/models.rs:1: timing.perf-clock`, `${perf}/models.rs:3: timing.perf-clock`, `${perf}/models.rs:4: timing.perf-clock`, `${perf}/models.rs:5: timing.perf-clock`]);
  // The ratchet names the guarded clock to use, and offers no marker.
  const [problem] = ratchet(findTimings(root), []);
  assert.match(problem.message, /timing\.perf-clock: .*measure\.rs's now\(\)/);
  assert.doesNotMatch(problem.message, /mark an allowed one/);
});

test("a timing marker without a reason fails suppress-check", () => {
  const root = makeTree({ [rustTest]: `${marker}\nlet t = ${instant};\n` });
  assert.deepEqual(checkMarkers(root).map((p) => `${p.file}:${p.line}: ${p.rule}`), [`${rustTest}:1: suppress.reason`]);
});

/** Problems from the ratchet when `before` was allowed and the file now reads `after`. */
function ratchetOf(before: string, after: string): string[] {
  const allowed = allowEntries(findTimings(makeTree({ [rustTest]: before })));
  return ratchet(findTimings(makeTree({ [rustTest]: after })), allowed).map((p) => `${p.line ?? "-"}: ${p.rule}`);
}

const two = `let a = ${dur};\nrx.${recvT}(x);\n`;

test("ratchet: the same findings pass, also when the lines move", () => {
  assert.deepEqual(ratchetOf(two, two), []);
  assert.deepEqual(ratchetOf(two, `fn f() {}\n\n  rx.${recvT}(x);\nlet   a = ${dur};\n`), []);
});

test("ratchet: a new finding fails, also when the same change removes another", () => {
  assert.deepEqual(ratchetOf(two, `${two}${sleepCall}x);\n`), ["3: timing.new"]);
  assert.deepEqual(ratchetOf(two, `let a = ${dur};\n${sleepCall}x);\n`), ["2: timing.new", "-: timing.stale"]);
});

test("ratchet: an edited line is new, and a fixed one must leave the list", () => {
  assert.deepEqual(ratchetOf(two, `let a = ${dur300};\nrx.${recvT}(x);\n`), ["1: timing.new", "-: timing.stale"]);
  assert.deepEqual(ratchetOf(two, `rx.${recvT}(x);\n`), ["-: timing.stale"]);
});

test("ratchet: identical lines are counted, so a copy of an allowed line is new", () => {
  const once = `let a = ${dur};\n`;
  assert.deepEqual(ratchetOf(once, once + once), ["2: timing.new"]);
  assert.deepEqual(ratchetOf(once + once, once + once), []);
});

// Review of #85: the bypasses and gaps.

test("a trailing marker covers only its own line; a marker alone on its line covers the next one only", () => {
  const root = makeTree({
    [rustTest]: [
      `let a = ${instant}; ${marker} measured on purpose`,
      `let b = ${instant};`,
      `${marker} the next line only`,
      `let c = ${instant};`,
      `let d = ${instant};`,
    ].join("\n"),
  });
  assert.deepEqual(found(root), [`${rustTest}:2: timing.wall-clock`, `${rustTest}:5: timing.wall-clock`]);
});

test("a ceiling counts only as the argument of the timing call itself, outside strings and comments", () => {
  const hang = "HA" + "NG";
  const wait = "wait" + "Ms";
  const root = makeTree({
    [rustTest]: [
      `${sleepCall}${hang});`,
      `rx.${recvT}(${hang});`,
      `let s = "${hang}"; ${sleepCall}d);`,
      `${sleepCall}d); /* ${hang} */`,
      `const ${hang}: Duration = Duration::` + `from_secs(60);`,
    ].join("\n"),
    "scripts/x.test.ts": `${setT}r, 100); const ${wait} = 1;\n`,
  });
  assert.deepEqual(found(root), [
    `${rustTest}:3: timing.sleep`,
    `${rustTest}:4: timing.sleep`,
    `${rustTest}:5: timing.limit`,
    "scripts/x.test.ts:1: timing.sleep",
  ]);
});

test("scope: files declared by a cfg(test) mod, inner cfg(test), cfg(all(test, …)), and every TypeScript file under tests/", () => {
  const cfgTest = "#[cfg(" + "test)]";
  const root = makeTree({
    "modules/m/src/lib.rs": `${cfgTest}\nmod test_util;\npub fn run() { let d = ${dur}; }\n`,
    "modules/m/src/test_util.rs": `pub fn t() { let d = ${dur}; }\n`,
    "modules/m/src/a.rs": `${cfgTest}\nmod helpers;\nfn f() {}\n`,
    "modules/m/src/a/helpers.rs": `fn t() { let d = ${dur}; }\n`,
    "modules/m/src/inner.rs": `#![cfg(` + `test)]\nfn t() { let d = ${dur}; }\n`,
    "modules/m/src/raw.rs": `#[cfg(` + `test)]\nmod tests {\n    const S: &str = r#"{"a": "}"}"#;\n    fn t() { let d = ${dur}; }\n}\n`,
    "modules/m/src/all.rs": `fn run() { let d = ${dur}; }\n#[cfg(all(` + `test, feature = "x"))]\nfn t() {\n    let d = ${dur};\n}\nfn after() { let d = ${dur}; }\n`,
    "modules/m/src/mode.rs": `#![cfg(feature = "test-mode")]\nfn run() { let d = ${dur}; }\n`,
    "modules/m/src/either.rs": `#[cfg(any(` + `test, feature = "test-mode"))]\nmod scripted;\nfn f() {}\n`,
    "modules/m/src/either/scripted.rs": `fn run() { let d = ${dur}; }\n`,
    "modules/m/tests/unit/helper.ts": `const t = ${dateNow};\n`,
    "modules/m/tests/stress/a.stress.ts": `const t = ${dateNow};\n`,
  });
  assert.deepEqual(found(root), [
    "modules/m/src/a/helpers.rs:1: timing.limit",
    "modules/m/src/all.rs:4: timing.limit",
    "modules/m/src/inner.rs:2: timing.limit",
    "modules/m/src/raw.rs:4: timing.limit",
    "modules/m/src/test_util.rs:1: timing.limit",
    "modules/m/tests/stress/a.stress.ts:1: timing.wall-clock",
    "modules/m/tests/unit/helper.ts:1: timing.wall-clock",
  ]);
});

test("more forms: a Duration made with new, the system time, intervals, waiting for a timeout, and aliases of Instant and sleep", () => {
  const root = makeTree({
    [rustTest]: [
      `let d = Duration::` + `new(1, 0);`,
      `let t = SystemTime::` + `now();`,
      `let mut tick = tokio::time::inter` + `val(d);`,
      `use std::time::Instant as Clock;`,
      `let t = Clock::now();`,
      `use tokio::time::sl` + `eep as nap;`,
      `nap(d).await;`,
    ].join("\n"),
    "modules/m/tests/journeys/a.journey.ts": [
      `await page.waitFor` + `Timeout(500);`,
      `import { set` + `Timeout as wait } from "node:timers/promises";`,
      `await wait(5);`,
    ].join("\n"),
  });
  assert.deepEqual(found(root), [
    "modules/m/tests/a.rs:1: timing.limit",
    "modules/m/tests/a.rs:2: timing.wall-clock",
    "modules/m/tests/a.rs:3: timing.limit",
    "modules/m/tests/a.rs:5: timing.wall-clock",
    "modules/m/tests/a.rs:7: timing.sleep",
    "modules/m/tests/journeys/a.journey.ts:1: timing.limit",
    "modules/m/tests/journeys/a.journey.ts:3: timing.sleep",
  ]);
});

test("--prune drops the entries no longer found and never adds one; the check reports a stale entry", () => {
  const root = makeTree({ [rustTest]: `let a = ${dur};\n`, [allowPath]: "{}" });
  const allowed = allowEntries(findTimings(root));
  writeFileSync(join(root, allowPath), JSON.stringify({ about: "x", findings: [...allowed, `${rustTest} timing.wall-clock 0000000000000000 1`] }));
  // A new finding the list does not hold: prune must not add it.
  writeFileSync(join(root, rustTest), `let a = ${dur};\nrx.${recvT}(x);\n`);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "timing.ts"), "--root", root, ...args], { encoding: "utf8" });
  const check = run();
  assert.equal(check.status, 1);
  assert.match(check.stderr, /timing\.stale/);
  assert.match(check.stderr, /a\.rs:2: timing\.new/);
  assert.equal(run("--prune").status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(root, allowPath), "utf8")).findings, allowed);
});
