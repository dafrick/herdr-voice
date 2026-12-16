import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";
import { fetchModels, readModels } from "./model-cache.ts";

const body = Buffer.from("synthetic model bytes");
const sum = createHash("sha256").update(body).digest("hex");

/** A loopback server that serves `body` and counts requests; the tests never reach the network. */
async function server(): Promise<{ url: string; hits: () => number; close: () => void }> {
  let hits = 0;
  const s = createServer((_req, res) => {
    hits++;
    res.end(body);
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/model.bin`, hits: () => hits, close: () => s.close() };
}

test("a model is downloaded once, verified, and then served from the cache", async () => {
  const srv = await server();
  const dir = makeTree({});
  const models = [{ name: "tiny.bin", url: srv.url, sha256: sum, size: body.length }];
  assert.deepEqual(await fetchModels(models, dir), ["tiny.bin: downloaded"]);
  assert.deepEqual(await fetchModels(models, dir), ["tiny.bin: cached"]);
  assert.equal(srv.hits(), 1);
  assert.deepEqual(readFileSync(join(dir, "tiny.bin")), body);
  srv.close();
});

test("a checksum mismatch fails, names the model and leaves nothing behind", async () => {
  const srv = await server();
  const dir = makeTree({});
  const wrong = "0".repeat(64);
  await assert.rejects(
    fetchModels([{ name: "tiny.bin", url: srv.url, sha256: wrong, size: body.length }], dir),
    new RegExp(`tiny.bin: checksum mismatch: expected ${wrong}, got ${sum}`),
  );
  assert.deepEqual(readdirSync(dir), []);
  srv.close();
});

test("a download of the wrong size fails before its checksum is computed", async () => {
  const srv = await server();
  const dir = makeTree({});
  await assert.rejects(
    fetchModels([{ name: "tiny.bin", url: srv.url, sha256: sum, size: body.length + 1 }], dir),
    new RegExp(`tiny.bin: size mismatch: expected ${body.length + 1} bytes, got ${body.length}`),
  );
  assert.deepEqual(readdirSync(dir), []);
  srv.close();
});

test("a cached file that no longer matches is downloaded again", async () => {
  const srv = await server();
  const dir = makeTree({});
  writeFileSync(join(dir, "tiny.bin"), "corrupt");
  assert.deepEqual(await fetchModels([{ name: "tiny.bin", url: srv.url, sha256: sum, size: body.length }], dir), ["tiny.bin: downloaded"]);
  assert.equal(srv.hits(), 1);
  srv.close();
});

test("the models list needs plain names, https URLs and full checksums", () => {
  const list = (m: object) => makeTree({ "models.json": JSON.stringify({ models: [m] }) });
  const ok = { name: "ggml-tiny.en.bin", url: "https://example.org/m.bin", sha256: sum, size: 1 };
  assert.equal(readModels(join(list(ok), "models.json")).length, 1);
  assert.throws(() => readModels(join(list({ ...ok, name: "../x" }), "models.json")), /plain file name/);
  assert.throws(() => readModels(join(list({ ...ok, url: "http://example.org" }), "models.json")), /https/);
  assert.throws(() => readModels(join(list({ ...ok, sha256: "abc" }), "models.json")), /64 hex/);
});

test("the committed list is valid", () => {
  const file = join(import.meta.dirname, "../modules/earful/tests/models/models.json");
  assert.ok(existsSync(file));
  assert.ok(readModels(file).length > 0);
});
