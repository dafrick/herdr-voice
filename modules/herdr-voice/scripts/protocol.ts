// Generates the mod's protocol table, mod/lib/protocol.js, from Earful's published schema (ADR 0003, ADR 0010):
// the protocol version, the method names with their params, the events with their topics, the error numbers and
// the values of every enum. The mod is plain JavaScript run by herdr-app, so it cannot import Earful's TypeScript
// client; generating this file from the same schema keeps the two from drifting.
//
//   node modules/herdr-voice/scripts/protocol.ts          write it (`just mod-protocol-gen`)
//   node modules/herdr-voice/scripts/protocol.ts --check  fail when it differs from what would be written
//                                                         (`just mod-protocol-check`)
//
// `--schema <file>` and `--out <file>` are for tests.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const here = import.meta.dirname;
export const defaultSchema = resolve(here, "../../earful/schema/earful.openrpc.json");
export const defaultOut = resolve(here, "../mod/lib/protocol.js");

const COMPONENTS = "#/components/schemas/";
const BANNER =
  "// Generated from modules/earful/schema/earful.openrpc.json by modules/herdr-voice/scripts/protocol.ts.\n" +
  "// Do not edit; run `just mod-protocol-gen`.\n";

interface Schema {
  oneOf?: { const?: unknown }[];
  enum?: unknown[];
  properties?: Record<string, unknown>;
  required?: string[];
}

interface Doc {
  info: { version: string };
  methods: { name: string; summary: string; "x-params": { $ref: string } }[];
  "x-events": { name: string; "x-topic": string }[];
  components: { schemas: Record<string, Schema>; errors: Record<string, { code: number }> };
}

function refName(ref: string): string {
  if (!ref.startsWith(COMPONENTS)) throw new Error(`unexpected reference ${ref}`);
  return ref.slice(COMPONENTS.length);
}

/** The string values of an enum component (`oneOf` of consts, or `enum`), or null when it is not one. */
function enumValues(schema: Schema): string[] | null {
  if (schema.enum?.every((v) => typeof v === "string")) return schema.enum as string[];
  if (schema.oneOf?.length && schema.oneOf.every((o) => typeof o.const === "string")) {
    return schema.oneOf.map((o) => o.const as string);
  }
  return null;
}

const js = (value: unknown) => JSON.stringify(value);

/** The text of mod/lib/protocol.js for this schema. */
export function generate(schemaText: string): string {
  const doc = JSON.parse(schemaText) as Doc;
  const schemas = doc.components.schemas;
  const methods = doc.methods.map((m) => {
    const params = schemas[refName(m["x-params"].$ref)];
    const names = Object.keys(params?.properties ?? {}).sort();
    const required = (params?.required ?? []).slice().sort();
    return `  ${js(m.name)}: { params: ${js(names)}, required: ${js(required)} },`;
  });
  const events = doc["x-events"].map((e) => `  ${js(e.name)}: ${js(e["x-topic"])},`);
  const errors = Object.entries(doc.components.errors)
    .sort(([, a], [, b]) => a.code - b.code)
    .map(([name, e]) => `  ${name}: ${e.code},`);
  const enums = Object.keys(schemas)
    .sort()
    .flatMap((name) => {
      const values = enumValues(schemas[name]);
      return values ? [`  ${name}: ${js(values)},`] : [];
    });
  return [
    BANNER,
    "/** The protocol version of the schema these tables come from. `hello` asks for `NEEDED_PROTOCOL` (earful.js). */",
    `export const PROTOCOL_VERSION = ${js(doc.info.version)};`,
    "",
    "/** Every method, with the names of its params and which of them are required. */",
    "export const METHODS = {",
    ...methods,
    "};",
    "",
    "/** The topic to subscribe to for each event. */",
    "export const EVENT_TOPICS = {",
    ...events,
    "};",
    "",
    "/** The JSON-RPC error number of each protocol error. */",
    "export const ERROR_NUMBERS = {",
    ...errors,
    "};",
    "",
    "/** The values of each enum this protocol version knows. Later minor versions may send others (ADR 0010). */",
    "export const ENUMS = {",
    ...enums,
    "};",
    "",
  ].join("\n");
}

/** Problems as `file:line: rule: message`, or none when `out` holds `expected`. */
export function compare(expected: string, out: string, shownFrom = process.cwd()): string[] {
  const shown = relative(shownFrom, out);
  if (!existsSync(out)) return [`${shown}:1: mod-protocol.drift: missing; run \`just mod-protocol-gen\``];
  const actual = readFileSync(out, "utf8");
  if (actual === expected) return [];
  const a = actual.split("\n");
  const e = expected.split("\n");
  let line = a.findIndex((l, i) => l !== e[i]);
  if (line < 0) line = a.length;
  return [`${shown}:${line + 1}: mod-protocol.drift: out of date with the schema; run \`just mod-protocol-gen\``];
}

export function main(args: string[]): number {
  const value = (flag: string, fallback: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? resolve(args[i + 1]) : fallback;
  };
  const out = value("--out", defaultOut);
  const text = generate(readFileSync(value("--schema", defaultSchema), "utf8"));
  if (args.includes("--check")) {
    const problems = compare(text, out);
    for (const p of problems) console.error(p);
    if (problems.length === 0) console.log(`mod-protocol-check: ${relative(process.cwd(), out)} is up to date`);
    return problems.length === 0 ? 0 : 1;
  }
  writeFileSync(out, text);
  console.log(`wrote ${relative(process.cwd(), out)}`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
