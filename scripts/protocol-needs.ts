// `just protocol-needs-check`: each client says in `hello` which protocol version it needs (`NEEDED_PROTOCOL`, set by
// hand, ADR 0010), and nothing else keeps that number honest. This check does: everything a client *sends* must exist
// in the schema of the newest Earful release whose protocol is at that version. A client that starts sending
// something a later minor added fails here until its `NEEDED_PROTOCOL` is raised (modules/earful/CONTRIBUTING.md,
// "Changing the protocol", step 4).
//
//   node scripts/protocol-needs.ts
//
// The schema comes from git at the release tag (`git show <tag>:modules/earful/schema/earful.openrpc.json`), so the
// check runs offline. Tags are found as `compat-check` finds them (`earful-v*`, scripts/lib/semver.ts); a tag
// without a schema is not a candidate. When no release has the needed major.minor yet but the current schema does,
// the check uses the current schema, so the pull request that adds something and raises the constant can pass
// before the release. A needed version above the current one fails.
//
// "Uses" means what a client sends: the methods it calls, the fields of the params it builds, and the enum values it
// puts in them. What it only receives (events, result fields, error codes, a newer enum value it handles in a match)
// is not looked at, because an older service is harmless there: the client ignores what it does not know (ADR 0010).
// Each client uses the most reliable source it has. None reads a generated table (the mod's protocol.js, the
// TypeScript client's generated/protocol.ts): those hold the whole current schema, so they say what a client could
// use, not what it does.
//
// - The mod (plain JavaScript): the literals it passes to `call("method", { field: value, ... })` in its source
//   files: the method, the top-level keys of the params object, and the values it sends, either string literals or
//   `SINK["x"]` of a constant made by `known("Sink", [...])` (known.js). One level deeper too: the keys of an object
//   literal given as a field's value (`{ patch: { device: id } }`), or of a variable given there (`{ patch }`) that
//   the same file makes with `const patch = { ... }` and extends with `patch.key = ...`.
// - The CLI (Rust): in the files that import `crate::client` and in client.rs, the methods it calls
//   (`call::<Type>`, with the method name from the table in rpc.rs), the fields of the params structs it builds
//   (`Params { field: .., }`: a Rust literal names every field) and `Enum::Variant` paths of enums a params type holds.
//   `config set` builds its patch from text, so the keys in its `KEYS` list count as fields of `config.set`'s `patch`.
//
// A setting a later minor added may still be sent to a service that has it: a client lists such fields with the
// minor that added them (the CLI's `KEYS_SINCE`, the mod's `FIELDS_SINCE`) and checks `hello` before it sends them.
// A listed field is not held to `NEEDED_PROTOCOL`; an unlisted one is.
// - The TypeScript client: only what its own code (src/client.ts) sends: the `hello` call and its params. The
//   library can call any method of the schema it was generated from, but what an application calls is its own business.
//
// A client that yields no `hello` call fails, so a renamed `call` or a moved file cannot pass without being looked at.
//
// Limits: fields nested more than one level inside a params object, a method named by a variable or template, and
// `types::*` imports are not looked at. An item found neither in the needed schema nor in the current one is ignored here: the compiler (CLI),
// known.js (mod) and tsc (TypeScript) already refuse it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatProblem, repoRoot, walkFiles } from "./lib/repo.ts";
import type { Problem } from "./lib/repo.ts";
import { newestReleaseTag } from "./lib/semver.ts";
import { run } from "./lib/tools.ts";

const SCHEMA = "modules/earful/schema/earful.openrpc.json";
const RULE = "protocol-needs.missing";
const REFS = "#/components/schemas/";

/** One thing a client sends. `of` is the owner of a field or value: `method <name>`, `type <Name>` or the enum. */
export interface Use {
  client: string;
  kind: "method" | "field" | "value" | "enum value";
  name: string;
  /** For `value`: the string literal sent in field `name` of `of`. */
  value?: string;
  of?: string;
  /** For a nested `field`: the field of `of` whose object holds `name` (`patch` of `method config.set`). */
  via?: string;
  /** Listed by the client as added by a later minor, and sent only to a service that has it. */
  gated?: boolean;
  file: string;
  line: number;
}

interface SchemaNode {
  properties?: Record<string, unknown>;
  enum?: unknown[];
  oneOf?: { const?: unknown }[];
}

interface SchemaDoc {
  info: { version: string };
  methods: { name: string; "x-params": { $ref: string } }[];
  components: { schemas: Record<string, SchemaNode> };
}

/** What a schema offers, by name. */
export interface SchemaIndex {
  version: string;
  methods: Map<string, Set<string>>;
  enums: Map<string, string[]>;
  types: Map<string, Set<string>>;
  /** The enum each field holds, by owner (`method <name>` or `type <Name>`), when it holds one. */
  fieldEnums: Map<string, Map<string, string>>;
  /** The struct type each field holds, by owner, when it holds one. */
  fieldTypes: Map<string, Map<string, string>>;
  /** The struct and enum types a client can send: the params of every method and what they hold, transitively. */
  sendTypes: Set<string>;
  sendEnums: Set<string>;
}

function refsIn(node: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(node)) node.forEach((n) => refsIn(n, out));
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string" && v.startsWith(REFS)) out.add(v.slice(REFS.length));
      else refsIn(v, out);
    }
  }
  return out;
}

export function schemaIndex(text: string): SchemaIndex {
  const doc = JSON.parse(text) as SchemaDoc;
  const schemas = doc.components.schemas;
  const props = (name: string) => new Set(Object.keys(schemas[name]?.properties ?? {}));
  const enums = new Map<string, string[]>();
  const types = new Map<string, Set<string>>();
  for (const [name, s] of Object.entries(schemas)) {
    const values = s.enum ?? s.oneOf?.map((o) => o.const);
    if (values?.length && values.every((v) => typeof v === "string")) enums.set(name, values as string[]);
    else if (s.properties) types.set(name, props(name));
  }
  const fieldEnums = new Map<string, Map<string, string>>();
  const fieldTypes = new Map<string, Map<string, string>>();
  const ownerEnums = (owner: string, schemaName: string) => {
    const m = new Map<string, string>();
    const t = new Map<string, string>();
    for (const [field, node] of Object.entries(schemas[schemaName]?.properties ?? {})) {
      const refs = [...refsIn(node)];
      const e = refs.find((r) => enums.has(r));
      if (e) m.set(field, e);
      const ty = refs.find((r) => types.has(r));
      if (ty) t.set(field, ty);
    }
    fieldEnums.set(owner, m);
    fieldTypes.set(owner, t);
  };
  const methods = new Map<string, Set<string>>();
  const paramNames: string[] = [];
  for (const m of doc.methods) {
    const params = m["x-params"].$ref.slice(REFS.length);
    paramNames.push(params);
    methods.set(m.name, props(params));
    ownerEnums(`method ${m.name}`, params);
  }
  for (const name of types.keys()) ownerEnums(`type ${name}`, name);
  const sent = new Set<string>();
  const queue = [...paramNames];
  while (queue.length) {
    const n = queue.pop()!;
    if (sent.has(n)) continue;
    sent.add(n);
    queue.push(...refsIn(schemas[n]));
  }
  return {
    version: doc.info.version,
    methods,
    enums,
    types,
    fieldEnums,
    fieldTypes,
    sendTypes: new Set([...sent].filter((n) => types.has(n))),
    sendEnums: new Set([...sent].filter((n) => enums.has(n))),
  };
}

/** `major.minor` of the `NEEDED_PROTOCOL` constant in a client's source (`"1.0.0"` and `"1.0"` both), or null. */
export function neededProtocol(source: string): string | null {
  const m = /NEEDED_PROTOCOL\b[^=\n]*=\s*"(\d+)\.(\d+)(?:\.\d+)?"/.exec(source);
  return m ? `${m[1]}.${m[2]}` : null;
}

const minor = (version: string) => version.split(".").slice(0, 2).join(".");
const order = (v: string) => v.split(".").map(Number) as [number, number];
/** Whether major.minor `a` is above `b`. */
function above(a: string, b: string): boolean {
  const [x, y] = [order(a), order(b)];
  return x[0] !== y[0] ? x[0] > y[0] : x[1] > y[1];
}

/** The newest of `tags` whose schema's protocol (from `protocolOf`) has the major and minor of `needed`; null if none. */
export function pickTag(tags: string[], needed: string, protocolOf: (tag: string) => string | null): string | null {
  return newestReleaseTag(tags.filter((t) => minor(protocolOf(t) ?? "") === needed), "earful");
}

/** Replaces comments with spaces (newlines stay, so lines still count), leaving strings alone. */
function blankComments(text: string, rust: boolean): string {
  const char = rust ? /^'(\\.[^']*|[^'\\])'/ : null;
  let out = "";
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    const ch = c === "'" && char ? char.exec(text.slice(i, i + 12)) : null;
    if (ch) {
      out += ch[0];
      i += ch[0].length;
    } else if (c === '"' || c === "`" || (c === "'" && !rust)) {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") (out += " "), i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The `key: value` pairs at the top level of the `{ ... }` that opens at `open`; shorthand `c` has value "c", spreads are skipped. */
function topLevelPairs(text: string, open: number, rust: boolean): { key: string; value: string }[] {
  const segments: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "`" || (c === "'" && !rust)) {
      i++;
      while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1;
    } else if ("{([".includes(c)) depth++;
    else if ("})]".includes(c)) {
      depth--;
      if (depth === 0) {
        segments.push(text.slice(start, i));
        break;
      }
    } else if (c === "," && depth === 1) {
      segments.push(text.slice(start, i));
      start = i + 1;
    }
  }
  const pairs: { key: string; value: string }[] = [];
  for (const s of segments) {
    const m = /^\s*(?:["']([^"']+)["']|([A-Za-z_]\w*))\s*(?::(?!:)([\s\S]*)|$)/.exec(s);
    if (m) pairs.push({ key: m[1] ?? m[2], value: m[3] ?? m[2] });
  }
  return pairs;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** Uses of a JavaScript or TypeScript client, over all of its `files`. */
export function jsUses(client: string, files: Record<string, string>): Use[] {
  const blanked = Object.entries(files).map(([file, raw]) => [file, blankComments(raw, false)] as const);
  // Constants made by `known("Enum", [...])`, so `SINK["x"]` in a params object is the value "x" of the enum Sink.
  const consts = new Map<string, string>();
  for (const [, text] of blanked) {
    for (const m of text.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*known\(\s*["'](\w+)["']/g)) consts.set(m[1], m[2]);
  }
  // Fields a later minor added, sent only to a service that has them: `FIELDS_SINCE = { field: "1.2", ... }`.
  const gated = new Set<string>();
  for (const [, text] of blanked) {
    const m = /\bFIELDS_SINCE\s*=\s*\{/.exec(text);
    if (m) for (const { key } of topLevelPairs(text, m.index + m[0].length - 1, false)) gated.add(key);
  }
  const uses: Use[] = [];
  for (const [file, text] of blanked) {
    const add = (u: Omit<Use, "client" | "file" | "line">, index: number) => uses.push({ client, file, line: lineOf(text, index), ...u });
    /** The keys of the object a field's value is: an object literal, or a variable this file makes as one. */
    const nestedKeys = (value: string): string[] => {
      const v = value.trim();
      if (v.startsWith("{")) return topLevelPairs(v, 0, false).map((p) => p.key);
      if (!/^[A-Za-z_]\w*$/.test(v)) return [];
      const made = new RegExp(`\\b(?:const|let|var)\\s+${v}\\s*=\\s*\\{`).exec(text);
      if (!made) return [];
      const keys = topLevelPairs(text, made.index + made[0].length - 1, false).map((p) => p.key);
      for (const a of text.matchAll(new RegExp(`\\b${v}\\.(\\w+)\\s*=(?!=)`, "g"))) keys.push(a[1]);
      return keys;
    };
    for (const m of text.matchAll(/\bcall\(\s*(["'])([\w.]+)\1\s*(,\s*\{)?/g)) {
      const method = m[2];
      add({ kind: "method", name: method }, m.index);
      if (!m[3]) continue;
      for (const { key, value } of topLevelPairs(text, m.index + m[0].length - 1, false)) {
        add({ kind: "field", of: `method ${method}`, name: key }, m.index);
        for (const inner of nestedKeys(value)) add({ kind: "field", of: `method ${method}`, via: key, name: inner, gated: gated.has(inner) }, m.index);
        const rest = value.replace(/\b(\w+)(?:\[\s*["']([^"']+)["']\s*\]|\.(\w+))/g, (all, name: string, a?: string, b?: string) => {
          const e = consts.get(name);
          if (e) add({ kind: "enum value", of: e, name: (a ?? b)! }, m.index);
          return e ? " " : all;
        });
        // A literal compared with (`what === "copy"`) is read, not sent.
        for (const v of rest.replace(/[!=]==?\s*(["'])[^"']*\1/g, " ").matchAll(/(["'])([^"']*)\1/g)) add({ kind: "value", of: `method ${method}`, name: key, value: v[2] }, m.index);
      }
    }
  }
  return dedupe(uses);
}

/** Uses of the Rust CLI. `rpc` is rpc.rs (method names by type); `known` is what the current schema lets a client send. */
export function cliUses(input: { rpc: string; files: Record<string, string>; known: { enums: string[]; types: string[] } }): Use[] {
  const client = "the CLI";
  const names = new Map<string, string>(); // Rust type -> method name
  for (const m of input.rpc.matchAll(/\b(\w+)\s*=\s*"([\w.]+)"\s*[(\[]/g)) names.set(m[1], m[2]);
  const uses: Use[] = [];
  for (const [file, raw] of Object.entries(input.files)) {
    const text = blankComments(raw, true);
    const add = (u: Omit<Use, "client" | "file" | "line">, index: number) => uses.push({ client, file, line: lineOf(text, index), ...u });
    for (const m of text.matchAll(/\bcall::<(\w+)>/g)) {
      const name = names.get(m[1]);
      if (name) add({ kind: "method", name }, m.index);
    }
    for (const m of text.matchAll(/\b([A-Z]\w*)::([A-Z]\w*)\b/g)) {
      if (input.known.enums.includes(m[1])) add({ kind: "enum value", of: m[1], name: m[2] }, m.index);
    }
    // `config set`'s keys, the fields of `config.set`'s patch, and those it checks `hello` for (`KEYS_SINCE`).
    const since = /\bKEYS_SINCE\s*:[^=]*=\s*&\[([\s\S]*?)\];/.exec(text);
    const gated = new Set([...(since?.[1] ?? "").matchAll(/\(\s*"([\w.]+)"/g)].map((k) => k[1]));
    const keys = /\bconst KEYS\s*:[^=]*=\s*&\[([\s\S]*?)\];/.exec(text);
    if (keys) {
      for (const k of keys[1].matchAll(/"([\w.]+)"/g)) {
        add({ kind: "field", of: "method config.set", via: "patch", name: k[1].split(".")[0], gated: gated.has(k[1]) }, keys.index + k.index);
      }
    }
    for (const type of input.known.types) {
      for (const m of text.matchAll(new RegExp(`(?<!struct |enum |impl |-> )\\b${type}\\s*\\{`, "g"))) {
        for (const { key } of topLevelPairs(text, m.index + m[0].length - 1, true)) add({ kind: "field", of: `type ${type}`, name: key }, m.index);
      }
    }
  }
  return dedupe(uses);
}

function dedupe(uses: Use[]): Use[] {
  const seen = new Set<string>();
  return uses.filter((u) => {
    const key = [u.client, u.kind, u.of, u.via, u.name, u.value, u.file].join("\0");
    return !seen.has(key) && seen.add(key);
  });
}

const normal = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, ""); // Rust `HerdrTerminal` is the value "herdr-terminal"

function has(s: SchemaIndex, u: Use): boolean | "skip" {
  switch (u.kind) {
    case "method":
      return s.methods.has(u.name);
    case "enum value":
      return !!s.enums.get(u.of ?? "")?.some((v) => normal(v) === normal(u.name));
    case "field": {
      const [kind, owner] = (u.of ?? " ").split(" ");
      if (u.via) {
        // A field of the object held in field `via`; a missing `via` is reported by its own use.
        const holder = s.fieldTypes.get(u.of ?? "")?.get(u.via);
        const fields = holder ? s.types.get(holder) : undefined;
        return fields ? fields.has(u.name) : "skip";
      }
      const fields = kind === "method" ? s.methods.get(owner) : s.types.get(owner);
      return fields ? fields.has(u.name) : "skip"; // a missing owner is reported by its own use
    }
    case "value": {
      // A string sent in a field that holds an enum; a field of another type has nothing to check.
      const values = s.enums.get(s.fieldEnums.get(u.of ?? "")?.get(u.name) ?? "");
      return values ? values.includes(u.value ?? "") : "skip";
    }
  }
}

function describe(u: Use): string {
  switch (u.kind) {
    case "field":
      return u.via ? `field "${u.name}" of "${u.via}" in ${u.of}` : `field "${u.name}" of ${u.of}`;
    case "enum value":
      return `value "${u.name}" of enum ${u.of}`;
    case "value":
      return `value "${u.value}" in field "${u.name}" of ${u.of}`;
    default:
      return `${u.kind} "${u.name}"`;
  }
}

/** A problem for each of `uses` that `schema` (protocol `needed`, from `source`) lacks; `current` says which version has it. */
export function checkNeeds(uses: Use[], ctx: { client: string; needed: string; tag: string; schema: SchemaIndex; current: SchemaIndex }): Problem[] {
  const problems: Problem[] = [];
  for (const u of uses) {
    // Sent only to a service whose `hello` says it has it.
    if (u.gated) continue;
    if (has(ctx.schema, u) !== false) continue;
    // Not in the current schema either: the client's own compile or load check refuses it, so skip it here.
    if (has(ctx.current, u) === false) continue;
    problems.push({
      file: u.file,
      line: u.line,
      rule: RULE,
      message:
        `${ctx.client} needs protocol ${ctx.needed}, but sends ${describe(u)}, which is not in ${ctx.tag}'s schema (protocol ${ctx.schema.version}); ` +
        `it needs protocol ${minor(ctx.current.version)} or later: raise its NEEDED_PROTOCOL` +
        (u.via ? ", or list the field in KEYS_SINCE (CLI) or FIELDS_SINCE (mod) and send it only to a service that has it" : ""),
    });
  }
  return problems;
}

interface Client {
  name: string;
  /** The file with `NEEDED_PROTOCOL`. */
  constant: string;
  uses(read: (file: string) => string, files: (dir: string) => string[], current: SchemaIndex): Use[];
}

const CLI_SRC = "modules/earful/crates/earful/src";
const clients: Client[] = [
  {
    name: "the CLI",
    constant: `${CLI_SRC}/client.rs`,
    uses(read, list, current) {
      // The files that talk to the service: the client itself and everything that imports it.
      const all = list(CLI_SRC).filter((f) => f.endsWith(".rs"));
      const files = Object.fromEntries(all.map((f) => [f, read(f)]).filter(([f, t]) => f.endsWith("/client.rs") || /\bcrate::client\b/.test(t)));
      return cliUses({
        rpc: read("modules/earful/crates/earful-proto/src/rpc.rs"),
        files,
        known: { enums: [...current.sendEnums], types: [...current.sendTypes] },
      });
    },
  },
  {
    name: "the TypeScript client",
    constant: "modules/earful/clients/ts/src/client.ts",
    uses: (read) => jsUses("the TypeScript client", { "modules/earful/clients/ts/src/client.ts": read("modules/earful/clients/ts/src/client.ts") }),
  },
  {
    name: "the mod",
    constant: "modules/herdr-voice/mod/lib/earful.js",
    uses(read, list) {
      const files = list("modules/herdr-voice/mod").filter((f) => f.endsWith(".js") && !f.endsWith("/lib/protocol.js"));
      return jsUses("the mod", Object.fromEntries(files.map((f) => [f, read(f)])));
    },
  },
];

/** What the check needs from the repo; `gitEnv` reads it from git and the working tree. */
export interface Env {
  shallow: boolean;
  tags: string[];
  /** The schema at a tag, or null when the tag has none. */
  schemaAt(tag: string): string | null;
  /** The file's text, or null when it does not exist. */
  read(file: string): string | null;
  list(dir: string): string[];
  log(line: string): void;
}

export function gitEnv(root: string): Env {
  const git = (...args: string[]) => run("git", args, { cwd: root });
  return {
    shallow: git("rev-parse", "--is-shallow-repository").stdout.trim() === "true",
    tags: git("tag", "--list", "earful-v*").stdout.split("\n").filter(Boolean),
    schemaAt(tag) {
      const r = git("show", `${tag}:${SCHEMA}`);
      return r.status === 0 ? r.stdout : null;
    },
    read(file) {
      try {
        return readFileSync(join(root, file), "utf8");
      } catch {
        return null;
      }
    },
    list: (dir) => walkFiles(root, dir),
    log: (line) => console.log(line),
  };
}

export function check(env: Env): Problem[] {
  if (env.shallow) {
    return [{ file: SCHEMA, line: 1, rule: "protocol-needs.no-history", message: "a shallow clone cannot see the release tags; run `git fetch --unshallow --tags` (in CI, check out with fetch-depth 0)" }];
  }
  if (env.tags.length === 0) {
    env.log("protocol-needs-check: skipped: no earful-v* release tag yet");
    return [];
  }
  const cache = new Map<string, string | null>();
  const schemaAt = (tag: string) => (cache.has(tag) ? cache.get(tag)! : (cache.set(tag, env.schemaAt(tag)), cache.get(tag)!));
  const protocolOf = (tag: string) => {
    const text = schemaAt(tag);
    return text ? (JSON.parse(text) as SchemaDoc).info.version : null;
  };
  const read = (f: string) => env.read(f) ?? "";
  const currentText = env.read(SCHEMA);
  if (currentText === null) return [{ file: SCHEMA, line: 1, rule: "protocol-needs.no-schema", message: "the schema is missing" }];
  const current = schemaIndex(currentText);
  const problems: Problem[] = [];
  for (const c of clients) {
    const source = env.read(c.constant);
    if (source === null) continue;
    const needed = neededProtocol(source);
    if (!needed) {
      problems.push({ file: c.constant, line: 1, rule: "protocol-needs.no-constant", message: `${c.name}: NEEDED_PROTOCOL not found` });
      continue;
    }
    // The newest release at that protocol; before the release exists, the current schema if it is at that protocol.
    const tag = pickTag(env.tags, needed, protocolOf);
    let schema: SchemaIndex;
    let label: string;
    if (tag) {
      [schema, label] = [schemaIndex(schemaAt(tag)!), tag];
    } else if (minor(current.version) === needed) {
      [schema, label] = [current, "the current schema"];
    } else {
      const known = env.tags.map((t) => `${t}: ${protocolOf(t) ?? "no schema"}`).join(", ") || "no release";
      problems.push({
        file: c.constant,
        line: 1,
        rule: RULE,
        message: above(needed, current.version)
          ? `${c.name} needs protocol ${needed}, which is above the current schema's ${current.version}`
          : `${c.name} needs protocol ${needed}, but no release has it (releases: ${known}; current schema: ${current.version})`,
      });
      continue;
    }
    env.log(`protocol-needs-check: ${c.name} needs ${needed}: checking against ${label}`);
    const uses = c.uses(read, env.list, current);
    if (!uses.some((u) => u.kind === "method" && u.name === "hello")) {
      problems.push({ file: c.constant, line: 1, rule: "protocol-needs.no-uses", message: `${c.name}: found no \`hello\` call in its sources, so the check cannot tell what it uses; update scripts/protocol-needs.ts` });
      continue;
    }
    problems.push(...checkNeeds(uses, { client: c.name, needed, tag: label, schema, current }));
  }
  return problems;
}

if (import.meta.main) {
  const env = gitEnv(repoRoot);
  const problems = check(env);
  for (const p of problems) console.error(formatProblem(p));
  if (problems.length > 0) {
    console.error(`protocol-needs-check: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
    process.exit(1);
  }
  console.log("protocol-needs-check: ok");
}
