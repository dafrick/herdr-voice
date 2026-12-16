import { test } from "node:test";
import assert from "node:assert/strict";
import { checkEarfulLock, lockPath } from "./earful-lock.ts";
import type { Fetch } from "./earful-lock.ts";
import { makeTree } from "../lib/fixture.ts";
import { assetUrl, formatSums } from "../lib/release.ts";

const tag = "earful-v0.1.0";
const x86 = "a".repeat(64);
const arm = "b".repeat(64);
const url = (name: string) => assetUrl(tag, name);

const goodLock = {
  version: "0.1.0",
  protocol: "1.0.0",
  assets: {
    "linux-x86_64": { url: url("earful-0.1.0-linux-x86_64.tar.gz"), sha256: x86 },
    "linux-aarch64": { url: url("earful-0.1.0-linux-aarch64.tar.gz"), sha256: arm },
  },
};

/** A published release with these files; every other URL is a 404. */
function release(files: Record<string, string>): { fetch: Fetch; asked: string[] } {
  const asked: string[] = [];
  const fetch: Fetch = async (u, init) => {
    asked.push(`${init?.method ?? "GET"} ${u}`);
    const name = Object.keys(files).find((f) => url(f) === u);
    return name === undefined ? new Response("Not Found", { status: 404 }) : new Response(files[name], { status: 200 });
  };
  return { fetch, asked };
}

const goodRelease = () =>
  release({
    "earful-0.1.0-linux-x86_64.tar.gz": "x",
    "earful-0.1.0-linux-aarch64.tar.gz": "y",
    "earful.openrpc.json": JSON.stringify({ info: { version: "1.0.0" } }),
    SHA256SUMS: formatSums(new Map([["earful-0.1.0-linux-x86_64.tar.gz", x86], ["earful-0.1.0-linux-aarch64.tar.gz", arm]])),
  });

const tree = (lock: unknown) => makeTree({ [lockPath]: typeof lock === "string" ? lock : JSON.stringify(lock) });
const rules = (r: { problems: { rule: string }[] }) => r.problems.map((p) => p.rule);

test("passes when the lock names a published release with matching checksums", async () => {
  const { fetch, asked } = goodRelease();
  const r = await checkEarfulLock(tree(goodLock), { fetch: fetch });
  assert.deepEqual(r.problems, []);
  assert.ok(asked.includes(`GET ${url("SHA256SUMS")}`));
  assert.ok(asked.includes(`HEAD ${url("earful-0.1.0-linux-x86_64.tar.gz")}`));
});

test("is a note when there is no lock file yet", async () => {
  const r = await checkEarfulLock(makeTree({}), { fetch: goodRelease().fetch });
  assert.deepEqual(r.problems, []);
  assert.match(r.notes.join("\n"), /no earful.lock.json yet/);
});

test("fails when the release does not exist or is not published", async () => {
  const r = await checkEarfulLock(tree(goodLock), { fetch: release({}).fetch });
  assert.deepEqual(rules(r), ["earful-lock.release"]);
  assert.match(r.problems[0].message, /earful-v0.1.0/);
});

test("fails when a checksum differs from the release's SHA256SUMS", async () => {
  const lock = structuredClone(goodLock);
  lock.assets["linux-aarch64"].sha256 = "c".repeat(64);
  const r = await checkEarfulLock(tree(lock), { fetch: goodRelease().fetch });
  assert.deepEqual(rules(r), ["earful-lock.checksum"]);
  assert.match(r.problems[0].message, /linux-aarch64/);
});

test("fails when an asset is listed but cannot be downloaded", async () => {
  const { fetch } = release({
    "earful-0.1.0-linux-x86_64.tar.gz": "x",
    "earful.openrpc.json": JSON.stringify({ info: { version: "1.0.0" } }),
    SHA256SUMS: formatSums(new Map([["earful-0.1.0-linux-x86_64.tar.gz", x86], ["earful-0.1.0-linux-aarch64.tar.gz", arm]])),
  });
  const r = await checkEarfulLock(tree(goodLock), { fetch: fetch });
  assert.deepEqual(rules(r), ["earful-lock.asset"]);
});

test("fails when a URL is not the release's asset for that platform", async () => {
  const lock = structuredClone(goodLock);
  lock.assets["linux-x86_64"].url = "https://example.com/earful.tar.gz";
  const r = await checkEarfulLock(tree(lock), { fetch: goodRelease().fetch });
  assert.deepEqual(rules(r), ["earful-lock.url"]);
});

test("lock-check's offline pass checks the form and URLs but never fetches", async () => {
  const { fetch, asked } = goodRelease();
  assert.deepEqual((await checkEarfulLock(tree(goodLock), { online: false, fetch })).problems, []);
  const lock = structuredClone(goodLock);
  lock.assets["linux-x86_64"].url = "https://example.com/earful.tar.gz";
  assert.deepEqual(rules(await checkEarfulLock(tree(lock), { online: false, fetch })), ["earful-lock.url"]);
  assert.deepEqual(asked, []);
});

test("a schema that is not JSON is a protocol problem, not a network one", async () => {
  const { fetch } = release({
    "earful-0.1.0-linux-x86_64.tar.gz": "x",
    "earful-0.1.0-linux-aarch64.tar.gz": "y",
    "earful.openrpc.json": "<html>",
    SHA256SUMS: formatSums(new Map([["earful-0.1.0-linux-x86_64.tar.gz", x86], ["earful-0.1.0-linux-aarch64.tar.gz", arm]])),
  });
  assert.deepEqual(rules(await checkEarfulLock(tree(goodLock), { fetch })), ["earful-lock.protocol"]);
});

test("every request carries a timeout", async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const { fetch } = goodRelease();
  await checkEarfulLock(tree(goodLock), { fetch: (u, init) => { signals.push(init?.signal); return fetch(u, init); } });
  assert.ok(signals.length > 0 && signals.every((s) => s instanceof AbortSignal));
});

test("fails when the protocol differs from the released schema", async () => {
  const r = await checkEarfulLock(tree({ ...goodLock, protocol: "2.0.0" }), { fetch: goodRelease().fetch });
  assert.deepEqual(rules(r), ["earful-lock.protocol"]);
});

test("fails on a malformed lock file", async () => {
  for (const bad of ["{", { ...goodLock, version: "latest" }, { ...goodLock, assets: { "linux-x86_64": goodLock.assets["linux-x86_64"] } }]) {
    const r = await checkEarfulLock(tree(bad), { fetch: goodRelease().fetch });
    assert.deepEqual(rules(r), ["earful-lock.format"], JSON.stringify(bad));
  }
});

test("a network failure is a note locally and a problem in CI", async () => {
  const offline: Fetch = async () => {
    throw new TypeError("fetch failed");
  };
  const saved = process.env.CI;
  try {
    delete process.env.CI;
    const local = await checkEarfulLock(tree(goodLock), { fetch: offline });
    assert.deepEqual(local.problems, []);
    assert.match(local.notes.join("\n"), /skipped locally/);
    process.env.CI = "true";
    assert.deepEqual(rules(await checkEarfulLock(tree(goodLock), { fetch: offline })), ["earful-lock.network"]);
  } finally {
    if (saved === undefined) delete process.env.CI;
    else process.env.CI = saved;
  }
});
