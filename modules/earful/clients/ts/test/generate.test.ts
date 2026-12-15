// `client-check`: the checked-in generated files match the schema, and drift is caught with the fix named.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, defaultOut, defaultSchema, generate, main } from "../scripts/generate.ts";

const schema = readFileSync(defaultSchema, "utf8");

test("the checked-in client matches the schema", async () => {
  assert.deepEqual(compare(await generate(schema), defaultOut), []);
});

test("a schema change without regenerating fails client-check", async () => {
  const out = mkdtempSync(join(tmpdir(), "earful-client-"));
  try {
    for (const [name, text] of await generate(schema)) writeFileSync(join(out, name), text);
    // The schema gains a field the checked-in client does not have.
    const doc = JSON.parse(schema);
    doc.components.schemas.Session.properties.speech_ms = { type: "integer", description: "Milliseconds of speech." };
    const drifted = join(out, "drifted.json");
    writeFileSync(drifted, JSON.stringify(doc));
    const problems = compare(await generate(JSON.stringify(doc)), out, out);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^types\.ts:\d+: client\.drift: .*run `just schema-gen`$/);
    assert.equal(await main(["--check", "--schema", drifted, "--out", out]), 1);
    assert.equal(await main(["--check", "--out", out]), 0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a missing generated file fails client-check", async () => {
  const out = mkdtempSync(join(tmpdir(), "earful-client-"));
  try {
    const problems = compare(await generate(schema), out, out);
    assert.deepEqual(problems.map((p) => p.split(":")[0]), ["types.ts", "protocol.ts"]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the generated map names every method and event of the schema", async () => {
  const protocol = (await generate(schema)).get("protocol.ts") ?? "";
  const doc = JSON.parse(schema);
  for (const m of doc.methods) assert.ok(protocol.includes(`"${m.name}": { params:`), m.name);
  for (const e of doc["x-events"]) assert.ok(protocol.includes(`"${e.name}": T.`), e.name);
  assert.ok(protocol.includes(`PROTOCOL_VERSION = "${doc.info.version}"`));
});
