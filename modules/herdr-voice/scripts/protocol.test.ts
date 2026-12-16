// The mod's protocol table generator (scripts/protocol.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, defaultOut, defaultSchema, generate } from "./protocol.ts";

test("the committed table matches the schema", () => {
  assert.deepEqual(compare(generate(readFileSync(defaultSchema, "utf8")), defaultOut), []);
});

test("a changed schema makes the table stale, naming the line", () => {
  const schema = JSON.parse(readFileSync(defaultSchema, "utf8"));
  schema.info.version = "1.1.0";
  const dir = mkdtempSync(join(tmpdir(), "mod-protocol-"));
  const out = join(dir, "protocol.js");
  writeFileSync(out, readFileSync(defaultOut, "utf8"));
  const problems = compare(generate(JSON.stringify(schema)), out, dir);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^protocol\.js:\d+: mod-protocol\.drift: /);
});

test("enums, methods and errors come from the schema", () => {
  const text = generate(readFileSync(defaultSchema, "utf8"));
  assert.match(text, /"dictation\.start": \{ params: \["limit_s","sink","target"\], required: \["sink"\] \}/);
  assert.match(text, /busy: 1003,/);
  assert.match(text, /OutcomeCode: \["inserted",/);
});
