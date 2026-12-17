// `just protocol-needs-check`: each client says in `hello` which protocol version it needs (`NEEDED_PROTOCOL`, set by
// hand, ADR 0010), and nothing else keeps that number honest. This check does: everything a client uses must exist in
// the schema of the newest Earful release whose protocol is at that version. A client that starts using something a
// later minor added fails here until its `NEEDED_PROTOCOL` is raised (modules/earful/CONTRIBUTING.md, "Changing the
// protocol", step 4).
//
//   node scripts/protocol-needs.ts
//
// The schema comes from git at the release tag (`git show <tag>:modules/earful/schema/earful.openrpc.json`), so the
// check runs offline. Tags are found as `compat-check` finds them (`earful-v*`, scripts/lib/semver.ts).
//
// What "uses" means, per client. Each uses the most reliable source it has, and none reads the generated tables
// (the mod's protocol.js, the TypeScript client's generated/protocol.ts): those hold the whole current schema, so
// they say what a client could use, not what it does.
//
// - The mod (plain JavaScript): the string literals it passes to `call("method", { field, ... })` (the top-level
//   keys of the params object), and the names it checks against the schema at load time in known.js (`known("Enum",
//   [values])` and `knownEvents([...])`). Those lists are the mod's own statement of what it relies on, and known.js
//   already fails when one is absent from the *current* schema.
// - The CLI (Rust): the methods it calls (`call::<Type>`, with the type's method name from the table in rpc.rs),
//   the fields of the protocol structs it builds (`Params { field: .., }`: a Rust literal must name every field),
//   `Enum::Variant` paths and the protocol types it imports. The compiler already ties these to the *current*
//   types; this ties them to the old schema.
// - The TypeScript client: only what its own code (src/client.ts) uses: the `hello` call and its params, and the
//   generated types it imports. The library can call any method of the schema it was generated from, but what an
//   application calls is its own business.
//
// Limits: fields a client only reads from a result, and fields nested inside a params object, are not looked at. A
// type or value found neither in the needed schema nor in the current one is ignored here: the compiler (CLI),
// known.js (mod) and tsc (TypeScript) already refuse it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatProblem, repoRoot, walkFiles } from "./lib/repo.ts";
import type { Problem } from "./lib/repo.ts";
import { newestReleaseTag } from "./lib/semver.ts";
import { run } from "./lib/tools.ts";

const SCHEMA = "modules/earful/schema/earful.openrpc.json";
const RULE = "protocol-needs.missing";

/** One thing a client uses. `of` is the owner of a field or enum value: `method <name>`, `type <Name>` or the enum. */
export interface Use {
  client: string;
  kind: "method" | "event" | "field" | "enum value" | "type";
  name: string;
  of?: string;
  file: string;
  line: number;
}

interface SchemaDoc {
  info: { version: string };
  methods: { name: string; "x-params": { $ref: string } }[];
  "x-events": { name: string }[];
  components: { schemas: Record<string, { properties?: Record<string, unknown>; enum?: unknown[]; oneOf?: { const?: unknown }[] }> };
}

/** What a schema offers, by name. */
export interface SchemaIndex {
  version: string;
  methods: Map<string, Set<string>>;
  events: Set<string>;
  enums: Map<string, string[]>;
  types: Map<string, Set<string>>;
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
  return {
    version: doc.info.version,
    methods: new Map(doc.methods.map((m) => [m.name, props(m["x-params"].$ref.slice("#/components/schemas/".length))])),
    events: new Set(doc["x-events"].map((e) => e.name)),
    enums,
    types,
  };
}

/** `major.minor` of the `NEEDED_PROTOCOL` constant in a client's source (`"1.0.0"` and `"1.0"` both), or null. */
export function neededProtocol(source: string): string | null {
  const m = /NEEDED_PROTOCOL\b[^=\n]*=\s*"(\d+)\.(\d+)(?:\.\d+)?"/.exec(source);
  return m ? `${m[1]}.${m[2]}` : null;
}

/** The newest of `tags` whose schema's protocol (from `protocolOf`) has the major and minor of `needed`; null if none. */
export function pickTag(tags: string[], needed: string, protocolOf: (tag: string) => string | null): string | null {
  const fits = tags.filter((t) => (protocolOf(t) ?? "").split(".").slice(0, 2).join(".") === needed);
  return newestReleaseTag(fits, "earful");
}

/** Replaces comments with spaces (newlines stay, so lines still count), leaving strings alone. */
function blankComments(text: string, rust: boolean): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === '"' || c === "`" || (c === "'" && (!rust || /^'(\\.[^']*|[^'\\])'/.test(text.slice(i, i + 12))))) {
      const m = c === "'" && rust ? /^'(\\.[^']*|[^'\\])'/.exec(text.slice(i, i + 12)) : null;
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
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

/** The keys at the top level of the `{ ... }` that opens at `open`: `a: 1`, `"b": 2` and shorthand `c`; spreads are skipped. */
function topLevelKeys(text: string, open: number, rust: boolean): string[] {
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
  const keys: string[] = [];
  for (const s of segments) {
    const m = /^\s*(?:"([^"]+)"|([A-Za-z_]\w*))\s*(?::(?!:)|$)/.exec(s);
    if (m) keys.push(m[1] ?? m[2]);
  }
  return keys;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** Uses of a JavaScript or TypeScript client. `known` (the current schema) adds the generated types it imports. */
export function jsUses(client: string, files: Record<string, string>, known?: { types: string[] }): Use[] {
  const uses: Use[] = [];
  for (const [file, raw] of Object.entries(files)) {
    const text = blankComments(raw, false);
    const add = (u: Omit<Use, "client" | "file" | "line">, index: number) => uses.push({ client, file, line: lineOf(text, index), ...u });
    for (const m of text.matchAll(/\bcall\(\s*"([\w.]+)"\s*(,\s*\{)?/g)) {
      add({ kind: "method", name: m[1] }, m.index);
      if (m[2]) {
        for (const key of topLevelKeys(text, m.index + m[0].length - 1, false)) add({ kind: "field", of: `method ${m[1]}`, name: key }, m.index);
      }
    }
    for (const m of text.matchAll(/\bknown\(\s*"(\w+)"\s*,\s*\[([^\]]*)\]/g)) {
      for (const v of m[2].matchAll(/"([^"]+)"/g)) add({ kind: "enum value", of: m[1], name: v[1] }, m.index);
    }
    for (const m of text.matchAll(/\bknownEvents\(\s*\[([^\]]*)\]/g)) {
      for (const v of m[1].matchAll(/"([^"]+)"/g)) add({ kind: "event", name: v[1] }, m.index);
    }
    if (known) {
      for (const m of text.matchAll(/import\s+type\s*\{([^}]*)\}\s*from\s*"[^"]*generated\/types[^"]*"/g)) {
        for (const n of m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
          if (known.types.includes(n)) add({ kind: "type", name: n }, m.index);
        }
      }
    }
  }
  return uses;
}

/** Uses of the Rust CLI. `rpc` is rpc.rs (method and event names by type); `known` lists the current schema's names. */
export function cliUses(input: { rpc: string; files: Record<string, string>; known: { enums: string[]; types: string[] } }): Use[] {
  const client = "the CLI";
  const names = new Map<string, string>(); // Rust type -> method or event name
  for (const m of input.rpc.matchAll(/\b(\w+)\s*=\s*"([\w.]+)"\s*[(\[]/g)) names.set(m[1], m[2]);
  const uses: Use[] = [];
  for (const [file, raw] of Object.entries(input.files)) {
    const text = blankComments(raw, true);
    const add = (u: Omit<Use, "client" | "file" | "line">, index: number) => uses.push({ client, file, line: lineOf(text, index), ...u });
    for (const m of text.matchAll(/\bcall::<(\w+)>|\b(Event\w+)::NAME/g)) {
      const name = names.get(m[1] ?? m[2]);
      if (name) add({ kind: name.startsWith("event.") ? "event" : "method", name }, m.index);
    }
    for (const m of text.matchAll(/earful_proto::types::(?:\{([^}]*)\}|(\w+))/g)) {
      for (const n of (m[1] ?? m[2]).split(",").map((s) => s.trim()).filter(Boolean)) {
        if (input.known.types.includes(n) || input.known.enums.includes(n)) add({ kind: "type", name: n }, m.index);
      }
    }
    for (const m of text.matchAll(/\b([A-Z]\w*)::([A-Z]\w*)\b/g)) {
      if (input.known.enums.includes(m[1])) add({ kind: "enum value", of: m[1], name: m[2] }, m.index);
    }
    for (const type of input.known.types) {
      for (const m of text.matchAll(new RegExp(`(?<!struct |enum |impl |-> )\\b${type}\\s*\\{`, "g"))) {
        for (const key of topLevelKeys(text, m.index + m[0].length - 1, true)) add({ kind: "field", of: `type ${type}`, name: key }, m.index);
      }
    }
  }
  return dedupe(uses);
}

function dedupe(uses: Use[]): Use[] {
  const seen = new Set<string>();
  return uses.filter((u) => {
    const key = [u.client, u.kind, u.of, u.name, u.file].join("\0");
    return !seen.has(key) && seen.add(key);
  });
}

const normal = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, ""); // Rust `HerdrTerminal` is the value "herdr-terminal"

function has(s: SchemaIndex, u: Use): boolean | "skip" {
  switch (u.kind) {
    case "method":
      return s.methods.has(u.name);
    case "event":
      return s.events.has(u.name);
    case "type":
      return s.types.has(u.name) || s.enums.has(u.name);
    case "enum value":
      return !!s.enums.get(u.of ?? "")?.some((v) => normal(v) === normal(u.name));
    case "field": {
      const [kind, owner] = (u.of ?? " ").split(" ");
      const fields = kind === "method" ? s.methods.get(owner) : s.types.get(owner);
      return fields ? fields.has(u.name) : "skip"; // a missing owner is reported by its own use
    }
  }
}

function describe(u: Use): string {
  switch (u.kind) {
    case "field":
      return `field "${u.name}" of ${u.of}`;
    case "enum value":
      return `value "${u.name}" of enum ${u.of}`;
    default:
      return `${u.kind} "${u.name}"`;
  }
}

/** A problem for each of `uses` that the schema of release `tag` (protocol `needed`) lacks; `current` says which version has it. */
export function checkNeeds(uses: Use[], ctx: { client: string; needed: string; tag: string; schema: SchemaIndex; current: SchemaIndex }): Problem[] {
  const problems: Problem[] = [];
  for (const u of uses) {
    if (has(ctx.schema, u) !== false) continue;
    // Not in the current schema either: the client's own compile or load check refuses it, so skip it here.
    if (has(ctx.current, u) === false) continue;
    problems.push({
      file: u.file,
      line: u.line,
      rule: RULE,
      message:
        `${ctx.client} needs protocol ${ctx.needed}, but uses ${describe(u)}, which is not in ${ctx.tag}'s schema (protocol ${ctx.schema.version}); ` +
        `it needs protocol ${ctx.current.version} or later: raise its NEEDED_PROTOCOL`,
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

const clients: Client[] = [
  {
    name: "the CLI",
    constant: "modules/earful/crates/earful/src/client.rs",
    uses(read, list, current) {
      const dir = "modules/earful/crates/earful/src";
      const files = [...list(dir)].filter((f) => /\/(cli|client|output)(\.rs|\/[^/]*\.rs)$/.test(f));
      return cliUses({
        rpc: read("modules/earful/crates/earful-proto/src/rpc.rs"),
        files: Object.fromEntries(files.map((f) => [f, read(f)])),
        known: { enums: [...current.enums.keys()], types: [...current.types.keys()] },
      });
    },
  },
  {
    name: "the TypeScript client",
    constant: "modules/earful/clients/ts/src/client.ts",
    uses: (read, _list, current) => jsUses("the TypeScript client", { [`modules/earful/clients/ts/src/client.ts`]: read("modules/earful/clients/ts/src/client.ts") }, { types: [...current.types.keys()] }),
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

export function main(root: string): Problem[] {
  const git = (...args: string[]) => run("git", args, { cwd: root });
  if (git("rev-parse", "--is-shallow-repository").stdout.trim() === "true") {
    return [{ file: SCHEMA, line: 1, rule: "protocol-needs.no-history", message: "a shallow clone cannot see the release tags; run `git fetch --unshallow --tags` (in CI, check out with fetch-depth 0)" }];
  }
  const tags = git("tag", "--list", "earful-v*").stdout.split("\n").filter(Boolean);
  if (tags.length === 0) {
    console.log("protocol-needs-check: skipped: no earful-v* release tag yet");
    return [];
  }
  const schemaAt = new Map<string, string | null>();
  const schemaText = (tag: string) => {
    if (!schemaAt.has(tag)) {
      const r = git("show", `${tag}:${SCHEMA}`);
      schemaAt.set(tag, r.status === 0 ? r.stdout : null);
    }
    return schemaAt.get(tag) ?? null;
  };
  const protocolOf = (tag: string) => {
    const text = schemaText(tag);
    return text ? (JSON.parse(text) as SchemaDoc).info.version : null;
  };
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  const list = (dir: string) => walkFiles(root, dir);
  const current = schemaIndex(read(SCHEMA));
  const problems: Problem[] = [];
  for (const c of clients) {
    if (!existsSync(join(root, c.constant))) continue;
    const needed = neededProtocol(read(c.constant));
    if (!needed) {
      problems.push({ file: c.constant, line: 1, rule: "protocol-needs.no-constant", message: `${c.name}: NEEDED_PROTOCOL not found` });
      continue;
    }
    const tag = pickTag(tags, needed, protocolOf);
    if (!tag) {
      problems.push({ file: c.constant, line: 1, rule: RULE, message: `${c.name} needs protocol ${needed}, but no earful-v* release has it (newest: ${tags.join(", ")})` });
      continue;
    }
    console.log(`protocol-needs-check: ${c.name} needs ${needed}: checking against ${tag}`);
    problems.push(...checkNeeds(c.uses(read, list, current), { client: c.name, needed, tag, schema: schemaIndex(schemaText(tag)!), current }));
  }
  return problems;
}

if (import.meta.main) {
  const problems = main(repoRoot);
  for (const p of problems) console.error(formatProblem(p));
  if (problems.length > 0) {
    console.error(`protocol-needs-check: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
    process.exit(1);
  }
  console.log("protocol-needs-check: ok");
}
