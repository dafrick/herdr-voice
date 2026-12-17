import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./lib/repo.ts";
import { checkNeeds, cliUses, jsUses, neededProtocol, pickTag, schemaIndex } from "./protocol-needs.ts";
import type { Use } from "./protocol-needs.ts";

/** A small schema in the shape of earful.openrpc.json. */
function schema(version: string, extra: { methods?: string[]; sinks?: string[]; fields?: string[] } = {}) {
  const methods = extra.methods ?? ["hello", "dictation.start"];
  return {
    info: { version },
    methods: methods.map((name) => ({ name, "x-params": { $ref: `#/components/schemas/${name === "hello" ? "HelloParams" : "StartParams"}` } })),
    "x-events": [{ name: "event.state", "x-topic": "state" }],
    components: {
      errors: { busy: { code: 1003 } },
      schemas: {
        HelloParams: { properties: { token: {}, protocol: {} } },
        StartParams: { properties: Object.fromEntries((extra.fields ?? ["sink"]).map((f) => [f, {}])) },
        Sink: { oneOf: (extra.sinks ?? ["clipboard"]).map((c) => ({ const: c })) },
      },
    },
  };
}

const index = (version: string, extra = {}) => schemaIndex(JSON.stringify(schema(version, extra)));
const mod = "modules/herdr-voice/mod/main.js";

test("the needed protocol is read from the constant of each client", () => {
  assert.equal(neededProtocol('export const NEEDED_PROTOCOL = "1.0.0";'), "1.0");
  assert.equal(neededProtocol('pub const NEEDED_PROTOCOL: &str = "1.2";'), "1.2");
  assert.equal(neededProtocol("nothing"), null);
});

test("the newest release tag at the needed protocol is the one whose schema has that major and minor", () => {
  const versions: Record<string, string> = { "earful-v0.1.0": "1.0.0", "earful-v0.2.0": "1.1.0", "earful-v0.2.1": "1.1.0", "earful-v0.3.0-rc.1": "1.2.0" };
  const pick = (needed: string) => pickTag(Object.keys(versions), needed, (t) => versions[t]);
  assert.equal(pick("1.0"), "earful-v0.1.0");
  assert.equal(pick("1.1"), "earful-v0.2.1");
  assert.equal(pick("2.0"), null);
});

test("a JavaScript client's uses are its method calls, params, events and enum values", () => {
  const src = [
    'await client.call("dictation.start", { sink: SINK.x, target, ...rest, patch: { deep: 1 } });',
    'const a = known("Sink", ["clipboard", "return"]);',
    'const e = knownEvents(["event.state"]);',
    '// client.call("commented.out", {})',
  ].join("\n");
  const uses = jsUses("mod", { [mod]: src }).map((u) => `${u.kind} ${u.of ?? ""} ${u.name}`);
  assert.deepEqual(uses.sort(), [
    "enum value Sink clipboard",
    "enum value Sink return",
    "event  event.state",
    "field method dictation.start sink",
    "field method dictation.start target",
    "field method dictation.start patch",
    "method  dictation.start",
  ].sort());
});

test("a Rust client's uses are the methods it calls, the fields it sets, enum values and errors", () => {
  const rpc = 'Hello = "hello" (HelloParams => HelloResult) [A] "x";\n    DictationStart = "dictation.start" (StartParams => R) [] "y";';
  const src = [
    "use earful_proto::types::{StartParams, Sink};",
    "let p = StartParams { sink: Sink::Clipboard, target, ..Default::default() };",
    "client.call::<DictationStart>(&p).await?;",
    "match e { Some(ErrorCode::Busy) => {} _ => {} }",
  ].join("\n");
  const uses = cliUses({ rpc, files: { "cli.rs": src }, known: { enums: ["Sink", "ErrorCode"], types: ["StartParams"] } }).map((u) => `${u.kind} ${u.of ?? ""} ${u.name}`);
  assert.deepEqual(uses.sort(), [
    "enum value ErrorCode Busy",
    "enum value Sink Clipboard",
    "field type StartParams sink",
    "field type StartParams target",
    "method  dictation.start",
    "type  Sink",
    "type  StartParams",
  ].sort());
});

test("an item missing from the needed version's schema fails, naming the client, the item and the version", () => {
  const old = index("1.0.0");
  const uses: Use[] = [
    { client: "the mod", kind: "method", name: "devices.monitor", file: mod, line: 7 },
    { client: "the mod", kind: "field", of: "method dictation.start", name: "newfield", file: mod, line: 8 },
    { client: "the mod", kind: "enum value", of: "Sink", name: "herdr-terminal", file: mod, line: 9 },
    { client: "the mod", kind: "event", name: "event.state", file: mod, line: 10 },
  ];
  const current = index("1.1.0", { methods: ["hello", "dictation.start", "devices.monitor"], fields: ["sink", "newfield"], sinks: ["clipboard", "herdr-terminal"] });
  const problems = checkNeeds(uses, { client: "the mod", needed: "1.0", tag: "earful-v0.1.0-rc.1", schema: old, current });
  assert.equal(problems.length, 3);
  assert.deepEqual(problems.map((p) => p.line), [7, 8, 9]);
  for (const p of problems) {
    assert.equal(p.file, mod);
    assert.match(p.message, /the mod needs protocol 1\.0/);
    assert.match(p.message, /earful-v0\.1\.0-rc\.1/);
    assert.match(p.message, /1\.1\.0/); // the version that has it
  }
  assert.match(problems[0].message, /method "devices\.monitor"/);
  assert.match(problems[1].message, /field "newfield" of method dictation\.start/);
  assert.match(problems[2].message, /value "herdr-terminal" of enum Sink/);
});

test("uses that the needed version's schema has pass", () => {
  const s = index("1.0.0", { sinks: ["clipboard", "herdr-terminal"] });
  const uses: Use[] = [
    { client: "c", kind: "method", name: "hello", file: "f", line: 1 },
    { client: "c", kind: "field", of: "method hello", name: "token", file: "f", line: 1 },
    { client: "c", kind: "enum value", of: "Sink", name: "HerdrTerminal", file: "f", line: 1 },
    { client: "c", kind: "event", name: "event.state", file: "f", line: 1 },
  ];
  assert.deepEqual(checkNeeds(uses, { client: "c", needed: "1.0", tag: "t", schema: s, current: s }), []);
});

test("the code in this repo passes (offline, against the schema in git)", { skip: !existsSync(join(repoRoot, ".git")) }, () => {
  const tags = spawnSync("git", ["tag", "--list", "earful-v*"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
  if (!tags) return; // no release tag in this clone: the check skips too
  const r = spawnSync("node", ["scripts/protocol-needs.ts"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(readFileSync(join(repoRoot, "scripts/protocol-needs.ts"), "utf8"), /NEEDED_PROTOCOL/);
});
