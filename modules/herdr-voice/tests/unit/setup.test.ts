// Setup and placement helpers (mod/lib/install.js, placement.js, leader.js, keys.js, practice.js).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { InstallError, earfulStep, installEarful, parseLock, platformKey } from "../../mod/lib/install.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { BUILT_IN, copyName, copyTitle, micIn, tabNode, withMic, withoutMic } from "../../mod/lib/placement.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { LEADER_KEY, LEASE_MS, Leader, practicing } from "../../mod/lib/leader.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { keyLabel, keyStatus, withBinding } from "../../mod/lib/keys.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { FLAT_MS, FlatWatch, coach } from "../../mod/lib/practice.js";

const sha = "a".repeat(64);
const lock = {
  version: "0.2.0",
  protocol: "1.0.0",
  assets: {
    "linux-x86_64": { url: "https://github.com/dafrick/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz", sha256: sha },
    "linux-aarch64": { url: "https://github.com/dafrick/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-aarch64.tar.gz", sha256: sha },
  },
};

test("the lock file must name Earful's releases (loopback only when allowed)", () => {
  assert.equal(parseLock(JSON.stringify(lock)).version, "0.2.0");
  const local = { ...lock, assets: { "linux-x86_64": { url: "http://127.0.0.1:4100/e.tar.gz", sha256: sha } } };
  assert.throws(() => parseLock(JSON.stringify(local)), /bad entry/);
  assert.equal(parseLock(JSON.stringify(local), { loopback: true }).version, "0.2.0");
  const evil = { ...lock, assets: { "linux-x86_64": { url: "https://example.com/e.tar.gz", sha256: sha } } };
  assert.throws(() => parseLock(JSON.stringify(evil), { loopback: true }), /bad entry/);
  assert.throws(() => parseLock("{"), /broken/);
  assert.equal(platformKey("x86_64\n"), "linux-x86_64");
  assert.equal(platformKey("riscv64"), null);
});

/** A fake `exec` that records commands; `answers(cmd, args)` gives the result. */
function fakeExec(answers: (cmd: string, args: string[]) => { code?: number; stdout?: string } | undefined) {
  const calls: string[][] = [];
  const exec = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const a = answers(cmd, args) ?? {};
    return { code: a.code ?? 0, stdout: a.stdout ?? "", stderr: "" };
  };
  return { exec, calls };
}

test("install: download, verify, unpack, check, then the current link", async () => {
  const steps: string[] = [];
  const { exec, calls } = fakeExec((cmd) => {
    if (cmd === "uname") return { stdout: "x86_64\n" };
    if (cmd === "sha256sum") return { stdout: `${sha}  /d/earful/bin/.download-0.2.0.tar.gz\n` };
    if (cmd.endsWith("/earful")) return { stdout: JSON.stringify({ version: "0.2.0", protocol: "1.0.0" }) };
  });
  const r = await installEarful({ exec, lock, dataHome: "/d", step: (s: string) => steps.push(s) });
  assert.deepEqual(r, { bin: "/d/earful/bin/current/earful", version: "0.2.0" });
  assert.deepEqual(steps, ["download", "verify", "unpack", "check", "done"]);
  const curl = calls.find((c) => c[0] === "curl")!;
  assert.ok(curl.includes("--proto") && curl.includes("=https"), curl.join(" "));
  const order = calls.map((c) => c[0]);
  assert.ok(order.indexOf("ln") > order.indexOf("/d/earful/bin/.unpack-0.2.0/earful"), "the link moves only after the check");
  assert.deepEqual(calls.at(-1), ["rm", "-rf", "/d/earful/bin/.download-0.2.0.tar.gz", "/d/earful/bin/.unpack-0.2.0"]);
});

test("install: a checksum mismatch installs nothing and says so", async () => {
  const { exec, calls } = fakeExec((cmd) => {
    if (cmd === "uname") return { stdout: "x86_64" };
    if (cmd === "sha256sum") return { stdout: `${"b".repeat(64)}  x` };
  });
  await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => e.kind === "verify" && /failed verification/.test(e.message));
  assert.ok(!calls.some((c) => c[0] === "tar" || c[0] === "ln"));
});

test("install: a binary that reports another version is not made current", async () => {
  const { exec, calls } = fakeExec((cmd) => {
    if (cmd === "uname") return { stdout: "aarch64" };
    if (cmd === "sha256sum") return { stdout: `${sha}  x` };
    if (cmd.endsWith("/earful")) return { stdout: JSON.stringify({ version: "0.1.0", protocol: "1.0.0" }) };
  });
  await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => e.kind === "check");
  assert.ok(!calls.some((c) => c[0] === "ln"));
});

test("the Earful step names install, update and newer", () => {
  assert.equal(earfulStep({ ok: true, version: "0.2.0" }, lock).done, true);
  assert.equal(earfulStep({ ok: false, need: "install" }, lock).action, "Install");
  const old = earfulStep({ ok: false, need: "update", found: { version: "0.1.0", fit: "too_old" } }, lock);
  assert.deepEqual([old.action, old.text], ["Update Earful", "Earful 0.1.0 is too old; herdr-voice needs Earful 0.2.0"]);
  assert.equal(earfulStep({ ok: false, need: "update", found: { version: "9.0.0", fit: "too_new" } }, lock).action, undefined);
  assert.equal(earfulStep({ ok: false, need: "install" }, null).action, null);
});

const layout = {
  id: "root",
  type: "row",
  children: [{ id: "side", type: "block", content: { mod: "spaces" } }, { id: "main", type: "block", content: { tab: "active" }, floating: [{ id: "board", content: { mod: "board" } }] }],
};

test("placement: the mic floats over the tab node, bottom right, and comes out again", () => {
  assert.equal(tabNode(layout).id, "main");
  assert.equal(micIn(layout), null);
  const shown = withMic(layout);
  assert.equal(micIn(shown), "shown");
  assert.deepEqual(tabNode(shown).floating.at(-1), { id: "herdr-voice-mic", content: { mod: "herdr-voice", props: {} }, edge: "bottom", align: "end" });
  assert.equal(tabNode(shown).floating.length, 2, "other floats stay");
  assert.equal(micIn(withMic(shown, { hidden: true })), "hidden");
  assert.equal(tabNode(withMic(shown, { hidden: true })).floating.length, 2, "the mic is replaced, not added twice");
  assert.deepEqual(withoutMic(shown), layout);
  assert.equal(micIn(layout), null, "the original is not changed");
  assert.throws(() => withMic({ id: "r", type: "block", content: { mod: "x" } }), /no terminals/);
  assert.deepEqual([BUILT_IN.includes("main"), copyName("main"), copyTitle("main")], [true, "main-mic", "Herdr + mic"]);
});

test("leader: one copy acts; another takes over when the lease runs out or is released", () => {
  const store = new Map<string, unknown>();
  let t = 1000;
  const env = { get: (k: string) => store.get(k), set: (k: string, v: unknown) => store.set(k, v), now: () => t };
  const a = new Leader({ id: "a", ...env });
  const b = new Leader({ id: "b", ...env });
  assert.equal(a.claim(), true);
  assert.equal(b.claim(), false, "the same command reaches b after a took it");
  assert.equal(a.claim(), true);
  t += LEASE_MS + 1;
  assert.equal(b.claim(), true, "a went quiet: b takes over");
  assert.equal(a.claim(), false);
  b.release();
  assert.equal(store.get(LEADER_KEY), null);
  assert.equal(a.claim(), true);
  assert.equal(practicing(env.get, t), false);
  store.set("herdr-voice.practice", { until: t + 10 });
  assert.equal(practicing(env.get, t), true);
});

test("keys: the default when free, alternatives when taken, the person's file kept", () => {
  assert.deepEqual(keyStatus([{ section: "global", keys: "ctrl-space", action: "herdr-voice.toggle" }]), { bound: "ctrl-space" });
  assert.equal(keyStatus([]).free[0], "ctrl-space");
  const taken = keyStatus([{ section: "terminal", keys: "ctrl-space", action: "send:x" }]);
  assert.deepEqual(taken.taken, { keys: "ctrl-space", action: "send:x" });
  assert.equal(taken.free[0], "ctrl-alt-space");
  const text = withBinding(JSON.stringify({ global: { "ctrl-t": "tab.new" }, terminal: { "ctrl-c": "terminal" } }), "ctrl-alt-space");
  assert.deepEqual(JSON.parse(text), { global: { "ctrl-t": "tab.new", "ctrl-alt-space": "herdr-voice.toggle" }, terminal: { "ctrl-c": "terminal" } });
  assert.equal(keyLabel("ctrl-alt-space"), "Ctrl+Alt+Space");
  assert.equal(keyLabel("f8"), "F8");
});

test("practice: flat for 4 s means it can't hear; any sound clears it", () => {
  let t = 0;
  const w = new FlatWatch(() => t);
  assert.equal(w.level([0, 0, 0, 0, 0, 0, 0, 0]), false);
  t = FLAT_MS;
  assert.equal(w.level([0, 0, 0, 0, 0, 0, 0, 0.01]), true);
  const heard = new FlatWatch(() => t);
  heard.level([0.5]);
  t += FLAT_MS * 2;
  assert.equal(heard.level([0]), false);
  assert.match(coach("recording", "Ctrl+Space"), /Speak now/);
});
