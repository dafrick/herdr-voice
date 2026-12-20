import { test } from "node:test";
import assert from "node:assert/strict";
import { allowEntries, findTimings, ratchet } from "./timing.ts";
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
      `const HANG: Duration = Duration::from_secs(60);`,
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
