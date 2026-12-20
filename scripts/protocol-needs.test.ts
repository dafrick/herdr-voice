import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { repoRoot } from "./lib/repo.ts";
import { check, cliUses, jsUses, neededProtocol, pickTag, schemaIndex } from "./protocol-needs.ts";
import type { Env } from "./protocol-needs.ts";

const SCHEMA = "modules/earful/schema/earful.openrpc.json";

/** A small schema in the shape of earful.openrpc.json. `since11` adds what protocol 1.1 would add. */
function schema(version: string, since11 = false): string {
  const sinks = since11 ? ["clipboard", "return", "inbox"] : ["clipboard", "return"];
  const startFields = since11 ? ["sink", "target", "extra"] : ["sink", "target"];
  const methods = ["hello", "dictation.start", "config.set", ...(since11 ? ["history.list"] : [])];
  const params: Record<string, string> = { hello: "HelloParams", "dictation.start": "StartParams", "config.set": "ConfigSetParams", "history.list": "HistoryParams" };
  const patchFields = since11 ? ["device", "clear_s"] : ["device"];
  return JSON.stringify({
    info: { version },
    methods: methods.map((name) => ({ name, "x-params": { $ref: `#/components/schemas/${params[name]}` } })),
    components: {
      schemas: {
        HelloParams: { properties: { token: {}, protocol: {}, client: {} } },
        HistoryParams: { properties: {} },
        ConfigSetParams: { properties: { patch: { $ref: "#/components/schemas/ConfigPatch" } } },
        ConfigPatch: { properties: Object.fromEntries(patchFields.map((f) => [f, {}])) },
        StartParams: { properties: Object.fromEntries(startFields.map((f) => [f, f === "sink" ? { $ref: "#/components/schemas/Sink" } : {}])) },
        Sink: { oneOf: sinks.map((c) => ({ const: c })) },
        Outcome: { oneOf: [{ const: "done" }] },
      },
    },
  });
}

const MOD_EARFUL = 'export const NEEDED_PROTOCOL = "1.0.0";\nclient.call("hello", { token, protocol: NEEDED_PROTOCOL });';
const TS_CLIENT = 'export const NEEDED_PROTOCOL = "1.0.0";\nclient.call("hello", { token: t, protocol: NEEDED_PROTOCOL });';
const CLI_CLIENT = 'pub const NEEDED_PROTOCOL: &str = "1.0";\nclient.call::<Hello>(&params).await?;';
const RPC = 'Hello = "hello" (HelloParams => R) [] "x";\n DictationStart = "dictation.start" (StartParams => R) [] "y";\n HistoryList = "history.list" (HistoryParams => R) [] "z";';

/** A repo with the three clients; `files` adds or replaces files. */
function env(files: Record<string, string>, opts: { tags?: Record<string, string | null>; current?: string; shallow?: boolean } = {}): Env {
  const all: Record<string, string> = {
    [SCHEMA]: opts.current ?? schema("1.0.0"),
    "modules/herdr-voice/mod/lib/earful.js": MOD_EARFUL,
    "modules/earful/clients/ts/src/client.ts": TS_CLIENT,
    "modules/earful/crates/earful/src/client.rs": CLI_CLIENT,
    "modules/earful/crates/earful-proto/src/rpc.rs": RPC,
    ...files,
  };
  const tags = opts.tags ?? { "earful-v0.1.0": schema("1.0.0") };
  return {
    shallow: opts.shallow ?? false,
    tags: Object.keys(tags),
    schemaAt: (t) => tags[t] ?? null,
    read: (f) => all[f] ?? null,
    list: (dir) => Object.keys(all).filter((f) => f.startsWith(`${dir}/`)),
    log: () => {},
  };
}

const messages = (e: Env) => check(e).map((p) => `${p.file}:${p.line}: ${p.message}`);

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

test("a JavaScript client's uses are what it sends: methods, params and values, in either quote style", () => {
  const src = [
    'const SINK = known("Sink", ["clipboard", "return"]);',
    "await client.call('dictation.start', { sink: SINK[\"return\"], target, ...rest, patch: { deep: 1 } });",
    'await c.call("result.copy", { variant: what === "copy" ? "final" : "raw" });',
    'const e = knownEvents(["event.state"]); known("ErrorCode", ["busy"]);',
    '// client.call("commented.out", {})',
  ].join("\n");
  const uses = jsUses("mod", { f: src }).map((u) => `${u.kind} ${u.of ?? ""} ${u.name}${u.value ? "=" + u.value : ""}`);
  assert.deepEqual(uses.sort(), [
    "enum value Sink return",
    "field method dictation.start deep",
    "field method dictation.start patch",
    "field method dictation.start sink",
    "field method dictation.start target",
    "field method result.copy variant",
    "method  dictation.start",
    "method  result.copy",
    "value method result.copy variant=final",
    "value method result.copy variant=raw",
  ]);
});

test("a Rust client's uses are the methods it calls, the fields it sets and the enum values it sends", () => {
  const rpc = 'Hello = "hello" (HelloParams => HelloResult) [A] "x";\n    DictationStart = "dictation.start" (StartParams => R) [] "y";';
  const src = [
    "let p = StartParams { sink: Sink::Clipboard, target, ..Default::default() };",
    "client.call::<DictationStart>(&p).await?;",
    "match e { Some(ErrorCode::Busy) => {} _ => {} }",
  ].join("\n");
  const uses = cliUses({ rpc, files: { "cli.rs": src }, known: { enums: ["Sink"], types: ["StartParams"] } }).map((u) => `${u.kind} ${u.of ?? ""} ${u.name}`);
  assert.deepEqual(uses.sort(), ["enum value Sink Clipboard", "field type StartParams sink", "field type StartParams target", "method  dictation.start"]);
});

test("the mod: a method, a field and a value that the needed version lacks each fail, naming client, item and version", () => {
  const e = env(
    { "modules/herdr-voice/mod/main.js": 'client.call("history.list", {});\nclient.call("dictation.start", { sink: "inbox", extra: 1 });' },
    { current: schema("1.1.0", true) },
  );
  const out = messages(e);
  assert.equal(out.length, 3, out.join("\n"));
  assert.match(out[0], /main\.js:1: .*the mod needs protocol 1\.0, but sends method "history\.list".*earful-v0\.1\.0.*protocol 1\.1 or later/);
  assert.match(out.join("\n"), /field "extra" of method dictation\.start/);
  assert.match(out.join("\n"), /value "inbox" in field "sink" of method dictation\.start/);
});

test("the TypeScript client: a method and a field that the needed version lacks fail", () => {
  const e = env(
    { "modules/earful/clients/ts/src/client.ts": TS_CLIENT + '\nthis.call("history.list", {});\nthis.call("dictation.start", { sink: "inbox", extra: 1 });' },
    { current: schema("1.1.0", true) },
  );
  const out = messages(e).filter((m) => m.includes("TypeScript client"));
  assert.equal(out.length, 3, out.join("\n"));
});

test("the CLI: a method, a field and a value that the needed version lacks fail; code that imports the client is scanned", () => {
  const e = env(
    {
      "modules/earful/crates/earful/src/newcmd.rs":
        "use crate::client::Client;\nclient.call::<HistoryList>(&p).await?;\nlet p = StartParams { sink: Sink::Inbox, extra: 1 };",
      "modules/earful/crates/earful/src/other.rs": "let p = StartParams { extra: 1 };", // does not import the client: not the CLI's
    },
    { current: schema("1.1.0", true) },
  );
  const out = messages(e).filter((m) => m.includes("the CLI"));
  assert.equal(out.length, 3, out.join("\n"));
  assert.match(out.join("\n"), /newcmd\.rs:2: .*method "history\.list"/);
  assert.ok(out.every((m) => !m.includes("other.rs")));
});

test("a client that sends only what the needed version has passes; receiving something newer is not a use", () => {
  const e = env(
    { "modules/herdr-voice/mod/main.js": 'client.call("dictation.start", { sink: "return" }); known("Sink", ["inbox"]); knownEvents(["event.new"]);' },
    { current: schema("1.1.0", true) },
  );
  assert.deepEqual(check(e), []);
});

test("with no release at the needed protocol, the current schema is used when it is at that protocol", () => {
  const files = { "modules/herdr-voice/mod/lib/earful.js": MOD_EARFUL.replace("1.0.0", "1.1.0"), "modules/herdr-voice/mod/main.js": 'client.call("history.list", {});' };
  const ok = env(files, { current: schema("1.1.0", true) });
  assert.deepEqual(messages(ok).filter((m) => m.includes("the mod")), []);
  // A needed version above the current one fails; one with no release below the current one fails too.
  const above = messages(env(files, { current: schema("1.0.0") })).filter((m) => m.includes("the mod"));
  assert.match(above.join(), /needs protocol 1\.1, which is above the current schema's 1\.0\.0/);
  const below = messages(env({ "modules/herdr-voice/mod/lib/earful.js": MOD_EARFUL }, { tags: { "earful-v0.2.0": schema("1.1.0") }, current: schema("1.1.0") }));
  assert.match(below.join(), /no release has it \(releases: earful-v0\.2\.0: 1\.1\.0; current schema: 1\.1\.0\)/);
});

test("a clone without release tags skips, a shallow clone fails, a missing constant fails, a silent extractor fails", () => {
  assert.deepEqual(check(env({}, { tags: {} })), []);
  assert.match(messages(env({}, { shallow: true })).join(), /no-history|shallow clone/);
  assert.match(messages(env({ "modules/herdr-voice/mod/lib/earful.js": "no constant" })).join(), /the mod: NEEDED_PROTOCOL not found/);
  const silent = messages(env({ "modules/earful/clients/ts/src/client.ts": 'export const NEEDED_PROTOCOL = "1.0.0";\nthis.rpc(x);' }));
  assert.match(silent.join(), /the TypeScript client: found no `hello` call/);
});

test("the code in this repo passes (offline, against the schema in git)", () => {
  const git = (...a: string[]) => spawnSync("git", a, { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
  // Like the check, this needs the release tags: a shallow clone or one without tags has nothing to compare with.
  if (git("rev-parse", "--is-shallow-repository") === "true" || !git("tag", "--list", "earful-v*")) return;
  const r = spawnSync("node", ["scripts/protocol-needs.ts"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test("fields inside a params object count: an object literal, a variable the file builds, and the CLI's config keys", () => {
  const current = { current: schema("1.1.0", true) };
  const literal = messages(env({ "modules/herdr-voice/mod/main.js": 'client.call("config.set", { patch: { device: id, clear_s: 5 } });' }, current));
  assert.equal(literal.length, 1, literal.join("\n"));
  assert.match(literal[0], /main\.js:1: .*field "clear_s" of "patch" in method config\.set/);
  const built = 'const patch = { device: d };\nif (x) patch.clear_s = 5;\nclient.call("config.set", { patch });';
  assert.equal(messages(env({ "modules/herdr-voice/mod/popup.js": built }, current)).length, 1);
  const keys = 'use crate::client::Client;\nconst KEYS: &[&str] = &["device", "clear_s"];';
  const cli = messages(env({ "modules/earful/crates/earful/src/settings.rs": keys }, current)).filter((m) => m.includes("the CLI"));
  assert.equal(cli.length, 1, cli.join("\n"));
  assert.match(cli[0], /field "clear_s" of "patch" in method config\.set/);
});

test("a field the client lists as added later, and checks hello for, is not held to NEEDED_PROTOCOL", () => {
  const current = { current: schema("1.1.0", true) };
  const mod = {
    "modules/herdr-voice/mod/lib/earful.js": `${MOD_EARFUL}\nexport const FIELDS_SINCE = { clear_s: "1.1" };`,
    "modules/herdr-voice/mod/popup.js": 'const patch = { device: d };\npatch.clear_s = 5;\nclient.call("config.set", { patch });',
  };
  assert.deepEqual(messages(env(mod, current)), []);
  const cli = 'use crate::client::Client;\nconst KEYS: &[&str] = &["device", "clear_s"];\nconst KEYS_SINCE: &[(&str, &str)] = &[("clear_s", "1.1")];';
  assert.deepEqual(messages(env({ "modules/earful/crates/earful/src/settings.rs": cli }, current)), []);
});
