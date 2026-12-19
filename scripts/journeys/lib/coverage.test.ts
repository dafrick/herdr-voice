import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTree } from "../../lib/fixture.ts";
import { repoRoot } from "../../lib/repo.ts";
import { clientName, coverageProblems, modTraffic, requiredSet, tokenize } from "./coverage.ts";
import type { Required, Traffic } from "./coverage.ts";

const protocol = `export const METHODS = {
  "hello": { params: [], required: [] },
  "config.set": { params: [], required: [] },
  "models.list": { params: [], required: [] },
  "models.remove": { params: [], required: [] },
  "service.stop": { params: [], required: [] },
};

export const EVENT_TOPICS = {
  "event.state": "state",
  "event.models": "models",
};
`;

/** A mod folder with the protocol table and `files`. */
function mod(files: Record<string, string>): string {
  const root = makeTree({ "mod/lib/protocol.js": protocol, "mod/lib/earful.js": 'export const CLIENT_NAME = "m";\n', ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`mod/${k}`, v])) });
  return root;
}
const required = (root: string) => requiredSet(join(root, "mod"), root);

test("comments, strings, templates and regex literals are told apart", () => {
  const t = tokenize('a("x"); // "no"\n/* "no" */ b(`y${z}w`); const r = /"no"/g; c(\'q\')');
  assert.deepEqual(t.filter((x) => x.kind !== "code").map((x) => `${x.kind}:${x.text}`), ["string:x", "template:y${}w", "string:q"]);
});

test("what the mod must cover: the method and event names it writes as literals, not the protocol table's", () => {
  const root = mod({
    "main.js": 'client.call("hello", {});\nclient.call("config.set", { patch });\n// call("models.remove") in a comment does not count\nclient.on(EVENT["event.state"], f);\n',
  });
  const r = required(root);
  assert.deepEqual([r.methods, r.events, r.problems], [["config.set", "hello"], ["event.state"], []]);
});

test("pure (method, params) forwarders are allowed; their callers name the method", () => {
  const root = mod({
    "main.js": [
      "class A {",
      "  async call(method, params) {",
      "    return await this.client?.call(method, params);",
      "  }",
      '  go() { this.call("models.list", {}); }',
      "}",
      "  constructor() { this.call = (method, params) => (this.client ? this.client.call(method, params) : null); }",
      "  pick() { use((method, params) => c.call(method, params), 1); }",
      "}",
      "const call = (method, params) => c?.call(method, params);",
      "export function call(method, params = {}) { return 1; }",
      "export async function use(call, at) { return call(\"config.set\", { at }); }",
    ].join("\n"),
  });
  assert.deepEqual(required(root), { methods: ["config.set", "models.list"], events: [], problems: [] });
});

test("a forwarder is only exempt as a whole expression, and only where its calls stay named `call`", () => {
  const cases: Record<string, RegExp> = {
    // One forwarder does not exempt a later call in the same stretch of code.
    "const call = (method, params) => c.call(method, params);\nfunction bad(x) { const method = pick(x); const params = {}; return client.call(method, params); }\n":
      /main\.js:2: .*method is not a literal/,
    // A forwarder kept under another name: the calls made through it are not checked.
    "const rpc = (method, params) => c.call(method, params);\n": /main\.js:1: .*forwarder.*not named `call`/,
    // Passed to a function whose parameter is not named `call`.
    "go((method, params) => c.call(method, params));\nfunction go(rpc) { return rpc(pick(), {}); }\n": /main\.js:1: .*forwarder.*go.*not named `call`/,
    // Passed to a function the mod does not define.
    "elsewhere((method, params) => c.call(method, params));\n": /main\.js:1: .*forwarder.*elsewhere/,
    // A name joined from parts.
    'function go(rpc) { return rpc(["models", "remove"].join("."), {}); }\n': /main\.js:1: .*built at runtime \(\["models", …\]\.join\)/,
    // `call` reached through a computed property.
    'client["call"](pick(), {});\n': /main\.js:1: .*\["call"\]/,
    'client?.["call"](pick(), {});\n': /main\.js:1: .*\["call"\]/,
  };
  for (const [src, want] of Object.entries(cases)) {
    const root = mod({ "main.js": src });
    const problems = required(root).problems.map((p) => `${p.file}:${p.line}: ${p.message}`);
    assert.equal(problems.length, 1, `${src}: ${problems.join("; ")}`);
    assert.match(problems[0], want, src);
  }
});

test("the client's `call` used other than by calling it is refused: it could carry a name the check never sees", () => {
  const cases: Record<string, RegExp> = {
    "const call = (method, params) => c.call(method, params);\nhelper(call);\nfunction helper(rpc) { return rpc(pick(), {}); }\n":
      /main\.js:2: .*`call` passed to helper, whose parameter is not named `call`/,
    "const rpc = client.call.bind(client);\nrpc(pick(), {});\n": /main\.js:1: .*`\.call` used without calling it/,
    "client.call.apply(client, [pick(), {}]);\n": /main\.js:1: .*`\.call` used without calling it/,
    "const { call: send } = client;\nsend(pick(), {});\n": /main\.js:1: .*`call` used without calling it/,
    "function insertAgain(call) { const c2 = call; return c2(pick(), {}); }\n": /main\.js:1: .*`call` used without calling it/,
    "Reflect.apply(client.call, client, [pick(), {}]);\n": /main\.js:1: .*`\.call` passed to apply, which the mod does not define/,
  };
  for (const [src, want] of Object.entries(cases)) {
    const root = mod({ "main.js": src });
    const problems = required(root).problems.map((p) => `${p.file}:${p.line}: ${p.message}`);
    assert.equal(problems.length, 1, `${src}: ${problems.join("; ")}`);
    assert.match(problems[0], want, src);
  }
  // It may stay named `call`: copied into another `call`, or handed to a parameter named `call` everywhere (through an object, so to a class member: `open` is one, since
  // `this.picker.open(…)` cannot reach a plain function). Lines are
  // counted across block comments.
  const root = mod({
    "main.js": "/*\n * x\n */\nclass A {\n  constructor(link) { this.call = this.link.call; }\n  async show() { await this.picker.open(this.call, 1); }\n  open(call, at) { return call(\"config.set\", { at }); }\n}\nconst f = (call) => call(\"models.list\", {});\nconst bad = c.call;\n",
  });
  const problems = required(root).problems;
  assert.deepEqual(problems.map((p) => `${p.line}: ${p.message.split(";")[0]}`), ["10: `.call` used without calling it (bound, applied, renamed or passed on)"]);
});

test("only a real definition's parameter list counts: a call followed by a block does not (#56)", () => {
  // `wrap(call)` then a block on the next line is a call and a block, not a function named `wrap` taking `call`.
  const bad = mod({
    "main.js": "const call = (method, params) => c.call(method, params);\nconst x = wrap(call)\n{\n  go();\n}\nfunction wrap(rpc) { return rpc(pick(), {}); }\n",
  });
  const problems = required(bad).problems.map((p) => `${p.file}:${p.line}: ${p.message}`);
  assert.equal(problems.length, 1, problems.join("; "));
  assert.match(problems[0], /main\.js:2: .*`call` passed to wrap, whose parameter is not named `call`/);
  // The same holds when the call is a statement: after `;`, after `}` and at the start of the file, outside any class or
  // object body, `name(call)` then a block is not a member.
  for (const src of [
    "function wrap(rpc) { return rpc(pick(), {}); }\ngo();\nwrap(call)\n{ x(); }\n",
    "function wrap(rpc) { return rpc(pick(), {}); }\nfunction z() {}\nwrap(call)\n{ x(); }\n",
    "wrap(call)\n{ x(); }\nfunction wrap(rpc) { return rpc(pick(), {}); }\n",
  ]) {
    const got = required(mod({ "main.js": src })).problems.map((p) => p.message);
    assert.equal(got.length, 1, `${src}: ${got.join("; ")}`);
    assert.match(got[0], /`call` passed to wrap, whose parameter is not named `call`/, src);
  }
  // A named function expression's own name is visible only inside it, so it is no bare definition.
  const inner = required(mod({ "main.js": 'const p = function inner(call) { return call("models.list", {}); };\ninner(call);\n' })).problems.map((p) => p.message);
  assert.equal(inner.length, 1, inner.join("; "));
  assert.match(inner[0], /`call` passed to inner, which the mod does not define/);
  // A test of `call` in control flow forwards nothing, so it is no reference to refuse.
  const guard = required(mod({ "main.js": 'function f(call) { if (call) { return call("models.list", {}); } switch (call) { default: } while (call) { break; } }\n' }));
  assert.deepEqual(guard.problems, []);
  // Every definition form still counts: declaration, expression, arrow, method.
  const ok = mod({
    "main.js": [
      'function a(call) { return call("models.list", {}); }',
      'const b = function (call) { return call("models.list", {}); };',
      'const c = (call) => call("models.list", {});',
      "class K { d(call) { return call(\"models.list\", {}); } static async e(call) { return call(\"models.list\", {}); } }",
      'const o = { m(call) { return call("models.list", {}); } };',
      "a(call); b(call); c(call); new K().d(call); K.e(call); o.m(call);",
      "",
    ].join("\n"),
  });
  const refs = required(ok).problems.map((p) => p.message);
  assert.equal(refs.length, 0, refs.join("; "));
});

test("a call's receiver separates a method from a function of the same name (#56)", () => {
  // `ui.present(call)` can only reach a method; the mod's `present(call)` here is a plain function.
  const bad = mod({
    "main.js": "function present(call) { return call(\"models.list\", {}); }\nui.present(call);\n",
  });
  const problems = required(bad).problems.map((p) => `${p.file}:${p.line}: ${p.message}`);
  assert.equal(problems.length, 1, problems.join("; "));
  assert.match(problems[0], /main\.js:2: .*`call` passed to present, which the mod does not define/);
  // And the reverse: a bare `present(call)` cannot reach a method.
  const bare = mod({
    "main.js": "class P { present(call) { return call(\"models.list\", {}); } }\npresent(call);\n",
  });
  assert.match(required(bare).problems.map((p) => p.message).join("; "), /`call` passed to present, which the mod does not define/);
  // A method reached through a receiver is fine (which object it is cannot be told from the text).
  const ok = mod({
    "main.js": "class P { present(call) { return call(\"models.list\", {}); } }\nclass U { run(call) { this.picker.present(call); } }\n",
  });
  assert.deepEqual(required(ok).problems, []);
});

test("a definition after a statement without a semicolon still counts (#56)", () => {
  // Nothing enforces semicolons, so a declaration or class member may follow a statement on the previous line.
  const ok = (src: string) => assert.deepEqual(required(mod({ "main.js": src })).problems, [], src);
  ok('const x = 1\nfunction present(call) { return call("models.list", {}) }\npresent(call)\n');
  ok('foo()\nfunction present(call) { return call("models.list", {}) }\npresent(call)\n');
  ok('const a = () => 1\nfunction present(call) { return call("models.list", {}) }\npresent(call)\n');
  ok('class P {\n  x = 1\n  present(call) { return call("models.list", {}) }\n}\nnew P().present(call)\n');
  ok('export default function present(call) { return call("models.list", {}) }\npresent(call)\n');
  // A function expression's own name is still no declaration, whatever precedes it.
  for (const head of ["const p =", "go(", "go(a,", "x ? y :", "[", "!", "a ||", "return"]) {
    const got = required(mod({ "main.js": `${head} function inner(call) { return call("models.list", {}) }\ninner(call)\n` })).problems.map((p) => p.message);
    assert.equal(got.length, 1, `${head}: ${got.join("; ")}`);
    assert.match(got[0], /`call` passed to inner, which the mod does not define/, head);
  }
});

test("a method or event name built at runtime fails loudly, naming the file and line", () => {
  const cases: Record<string, RegExp> = {
    'const verb = "list";\nclient.call(`models.${verb}`, {});\n': /main\.js:2: .*built at runtime \(`models\.\$\{\}`\)/,
    'client.call("models." + verb, {});\n': /built at runtime \("models\." \+ …\)/,
    "const name = pick();\nclient.call(name, {});\n": /main\.js:2: .*method is not a literal \(call\(name…\)\)/,
    "client.call(method, params);\n": /method is not a literal/,
    "client.on(topic, f);\n": /event is not a literal/,
    "client.on(EVENT[name], f);\n": /EVENT\[…\] indexed/,
    'client.call("models.delete", {});\n': /call\("models\.delete"\): no such protocol method/,
  };
  for (const [src, want] of Object.entries(cases)) {
    const root = mod({ "main.js": src });
    const problems = required(root).problems.map((p) => `${p.file}:${p.line}: ${p.message}`);
    assert.equal(problems.length, 1, `${src}: ${problems.join("; ")}`);
    assert.match(problems[0], want, src);
  }
});

test("the real mod builds no protocol name at runtime, and names 18 of the 20 methods and every event", () => {
  const modDir = join(repoRoot, "modules/herdr-voice/mod");
  const r = requiredSet(modDir, repoRoot);
  assert.deepEqual(r.problems, []);
  // service.stop and models.remove are the CLI's alone.
  assert.equal(r.methods.length, 18, r.methods.join(", "));
  assert.ok(!r.methods.includes("service.stop") && !r.methods.includes("models.remove"));
  assert.deepEqual(r.events, ["event.devices", "event.level", "event.models", "event.result", "event.state"]);
  assert.equal(clientName(modDir), "herdr-voice");
  assert.ok(readFileSync(join(modDir, "lib/earful.js"), "utf8").includes("client: { name: CLIENT_NAME"));
});

const line = (pid: number, connection: number, client: string, kind: "request" | "event", name: string) =>
  JSON.stringify({ pid, connection, client, [kind]: name });

test("only the mod's own connections count; the fixture's CLI calls do not", () => {
  const log = [
    line(1, 1, "herdr-voice", "request", "hello"),
    line(1, 1, "herdr-voice", "request", "config.set"),
    line(1, 1, "herdr-voice", "event", "event.state"),
    line(1, 2, "cli", "request", "hello"),
    line(1, 2, "cli", "request", "service.stop"),
    // A second service in the same path: its connection 1 is another one.
    line(2, 1, "cli", "request", "hello"),
    line(2, 1, "cli", "request", "models.remove"),
  ].join("\n");
  assert.deepEqual(modTraffic(log, "herdr-voice"), { methods: ["config.set", "hello"], events: ["event.state"] });
  assert.equal(modTraffic(null, "herdr-voice"), null);
});

const need: Required = { methods: ["config.set", "hello", "models.list"], events: ["event.models", "event.state"], problems: [] };
const full: Traffic = { methods: ["config.set", "hello", "models.list"], events: ["event.models", "event.state"] };
const messages = (smoke: { id: string; traffic: Traffic | null }[], r = need) => coverageProblems(r, smoke, "modules/m/mod").map((p) => p.message);

test("coverage: the @smoke paths together cover what the mod names", () => {
  assert.deepEqual(messages([{ id: "a", traffic: { methods: ["hello", "config.set"], events: ["event.state"] } }, { id: "b", traffic: { methods: ["hello", "models.list"], events: ["event.models"] } }]), []);
});

test("coverage fails on a missing method or event, naming it", () => {
  assert.match(messages([{ id: "a", traffic: { ...full, methods: ["hello", "models.list"] } }])[0], /do not use config\.set, which/);
  assert.match(messages([{ id: "a", traffic: { ...full, events: ["event.state"] } }])[0], /do not use event\.models \(event\)/);
});

test("coverage fails on a @smoke path with an empty or a missing log", () => {
  assert.match(messages([{ id: "a", traffic: full }, { id: "b", traffic: { methods: [], events: [] } }])[0], /path b logged no call/);
  assert.match(messages([{ id: "a", traffic: full }, { id: "b", traffic: null }])[0], /path b has no protocol log/);
});

test("coverage: a call from another client does not cover it", () => {
  const log = [line(1, 1, "herdr-voice", "request", "hello"), line(1, 1, "herdr-voice", "event", "event.models"), line(1, 1, "herdr-voice", "event", "event.state"),
    line(1, 1, "herdr-voice", "request", "models.list"), line(1, 2, "cli", "request", "hello"), line(1, 2, "cli", "request", "config.set")].join("\n");
  assert.match(messages([{ id: "a", traffic: modTraffic(log, "herdr-voice") }])[0], /do not use config\.set/);
});

test("coverage fails when no path is tagged @smoke, and when a name is built at runtime", () => {
  assert.match(messages([])[0], /no journey path is tagged @smoke/);
  const problem = { file: "m.js", line: 1, rule: "journey.smoke-coverage", message: "built at runtime" };
  assert.deepEqual(messages([{ id: "a", traffic: full }], { ...need, problems: [problem] }), ["built at runtime"]);
});
