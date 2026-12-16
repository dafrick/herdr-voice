// Finding Earful and its protocol fit (mod/lib/earful.js, design 9, ADR 0010, ADR 0016).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { protocolFit, resolveEarful } from "../../mod/lib/earful.js";

test("protocol fit: same major and at least our minor", () => {
  assert.equal(protocolFit("1.0.0", "1.0.0"), "ok");
  assert.equal(protocolFit("1.3.2", "1.2.0"), "ok");
  assert.equal(protocolFit("1.1.0", "1.2.0"), "too_old");
  assert.equal(protocolFit("0.9.0", "1.0.0"), "too_old");
  assert.equal(protocolFit("2.0.0", "1.0.0"), "too_new");
  assert.equal(protocolFit("garbage", "1.0.0"), "unknown");
});

type Exec = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
const versions = (byBin: Record<string, string | null>): Exec => async (cmd, args) => {
  if (cmd === "sh") return { code: 0, stdout: "/data", stderr: "" };
  assert.deepEqual(args, ["version", "--json"]);
  const protocol = byBin[cmd];
  if (protocol === undefined) throw new Error("not found");
  return protocol === null ? { code: 1, stdout: "", stderr: "broken" } : { code: 0, stdout: JSON.stringify({ version: "0.1.0", protocol }), stderr: "" };
};

test("the PATH copy wins when it fits", async () => {
  const r = await resolveEarful(versions({ earful: "1.0.0", "/data/earful/bin/current/earful": "1.0.0" }));
  assert.equal(r.ok, true);
  assert.equal(r.bin, "earful");
});

test("the data-folder copy is used when the PATH copy is too old", async () => {
  const r = await resolveEarful(versions({ earful: "0.9.0", "/data/earful/bin/current/earful": "1.0.0" }));
  assert.equal(r.bin, "/data/earful/bin/current/earful");
});

test("no Earful means install; only an unfitting one means update", async () => {
  assert.deepEqual(await resolveEarful(versions({})), { ok: false, need: "install" });
  const r = await resolveEarful(versions({ earful: "2.0.0" }));
  assert.equal(r.need, "update");
  assert.equal(r.found.fit, "too_new");
  assert.deepEqual(await resolveEarful(versions({ earful: null })), { ok: false, need: "install" });
});
