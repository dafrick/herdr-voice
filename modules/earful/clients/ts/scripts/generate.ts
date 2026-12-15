// Generates the TypeScript client's protocol files from the schema (ADR 0010):
//   src/generated/types.ts     one declaration per schema component, by json-schema-to-typescript
//   src/generated/protocol.ts  the protocol version, the typed method and event maps, and the error numbers
//
// `node scripts/generate.ts` writes them (`just schema-gen`); `--check` only compares them with what it would
// write and fails on any difference (`just client-check`). `--schema <file>` and `--out <dir>` are for tests.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "json-schema-to-typescript";
import type { JSONSchema } from "json-schema-to-typescript";

const here = dirname(fileURLToPath(import.meta.url));
export const defaultSchema = resolve(here, "../../../schema/earful.openrpc.json");
export const defaultOut = resolve(here, "../src/generated");

const COMPONENTS = "#/components/schemas/";
const BANNER = "// Generated from schema/earful.openrpc.json by clients/ts/scripts/generate.ts. Do not edit; run `just schema-gen`.\n";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

interface Doc {
  info: { version: string };
  methods: { name: string; summary: string; "x-params": { $ref: string }; result: { schema: { $ref: string } } }[];
  "x-events": { name: string; summary: string; "x-topic": string; "x-payload": { $ref: string } }[];
  components: { schemas: Record<string, JsonObject>; errors: Record<string, { code: number }> };
}

/** The component name a `$ref` points to. */
function refName(ref: string): string {
  if (!ref.startsWith(COMPONENTS)) throw new Error(`unexpected reference ${ref}`);
  return ref.slice(COMPONENTS.length);
}

/**
 * Replaces every reference with a `tsType` naming the component, so each component is compiled on its own and
 * a property keeps its own description instead of becoming a copy of the referenced type.
 */
function namedRefs(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(namedRefs);
  if (schema === null || typeof schema !== "object") return schema;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$ref" && typeof value === "string") out.tsType = refName(value);
    else out[key] = namedRefs(value);
  }
  return out;
}

function jsdoc(text: string, indent = ""): string {
  return `${indent}/** ${text.replaceAll("*/", "*\\/")} */\n`;
}

/** The generated files, by name. */
export async function generate(schemaText: string): Promise<Map<string, string>> {
  const doc = JSON.parse(schemaText) as Doc;
  const names = Object.keys(doc.components.schemas).sort();
  const parts: string[] = [];
  for (const name of names) {
    const schema = namedRefs(doc.components.schemas[name]) as JSONSchema;
    const ts = await compile(schema, name, {
      bannerComment: "",
      additionalProperties: false,
      declareExternallyReferenced: false,
      format: true,
      cwd: here,
      $refOptions: { resolve: { file: false, http: false } },
    });
    parts.push(ts.trim());
  }
  const types = `${BANNER}\n${parts.join("\n\n")}\n`;

  const methods = doc.methods.map((m) => {
    const params = refName(m["x-params"].$ref);
    const result = refName(m.result.schema.$ref);
    return `${jsdoc(m.summary, "  ")}  ${JSON.stringify(m.name)}: { params: T.${params}; result: T.${result} };`;
  });
  const events = doc["x-events"].map((e) => {
    return `${jsdoc(e.summary, "  ")}  ${JSON.stringify(e.name)}: T.${refName(e["x-payload"].$ref)};`;
  });
  const topics = doc["x-events"].map((e) => `  ${JSON.stringify(e.name)}: ${JSON.stringify(e["x-topic"])},`);
  const errors = Object.entries(doc.components.errors)
    .sort(([, a], [, b]) => a.code - b.code)
    .map(([name, e]) => `  ${name}: ${e.code},`);
  const protocol = [
    BANNER,
    `import type * as T from "./types.ts";`,
    "",
    "/** The protocol version this client was generated for. */",
    `export const PROTOCOL_VERSION = ${JSON.stringify(doc.info.version)};`,
    "",
    "/** Every method: its params and its result. */",
    "export interface Methods {",
    ...methods,
    "}",
    "",
    "/** Every event: the payload of its notification. */",
    "export interface Events {",
    ...events,
    "}",
    "",
    "/** The topic to subscribe to for each event. */",
    "export const EVENT_TOPICS = {",
    ...topics,
    "} as const satisfies Record<keyof Events, T.Topic>;",
    "",
    "/** The JSON-RPC error number of each protocol error. */",
    "export const ERROR_NUMBERS = {",
    ...errors,
    "} as const satisfies Record<T.ErrorCode, number>;",
    "",
  ].join("\n");

  return new Map([
    ["types.ts", types],
    ["protocol.ts", protocol],
  ]);
}

/** Problems, one per stale or missing file, as `file:line: rule: message`. */
export function compare(files: Map<string, string>, outDir: string, shownFrom = process.cwd()): string[] {
  const problems: string[] = [];
  for (const [name, expected] of files) {
    const path = join(outDir, name);
    const shown = relative(shownFrom, path);
    if (!existsSync(path)) {
      problems.push(`${shown}:1: client.drift: missing; run \`just schema-gen\``);
      continue;
    }
    const actual = readFileSync(path, "utf8");
    if (actual === expected) continue;
    const a = actual.split("\n");
    const e = expected.split("\n");
    let line = a.findIndex((l, i) => l !== e[i]);
    if (line < 0) line = a.length;
    problems.push(`${shown}:${line + 1}: client.drift: out of date with the schema; run \`just schema-gen\``);
  }
  return problems;
}

export async function main(args: string[]): Promise<number> {
  const value = (flag: string, fallback: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? resolve(args[i + 1]) : fallback;
  };
  const schema = value("--schema", defaultSchema);
  const out = value("--out", defaultOut);
  const files = await generate(readFileSync(schema, "utf8"));
  if (args.includes("--check")) {
    const problems = compare(files, out);
    for (const p of problems) console.error(p);
    if (problems.length === 0) console.log(`client-check: ${relative(process.cwd(), out)} is up to date`);
    return problems.length === 0 ? 0 : 1;
  }
  mkdirSync(out, { recursive: true });
  for (const [name, text] of files) writeFileSync(join(out, name), text);
  console.log(`wrote ${[...files.keys()].map((n) => relative(process.cwd(), join(out, n))).join(", ")}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
