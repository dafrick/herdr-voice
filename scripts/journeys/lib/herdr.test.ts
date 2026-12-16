import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../lib/repo.ts";
import { Herdr, settle } from "./herdr.ts";

const canRun = process.platform === "linux" && Boolean(process.env.EARFUL_JOURNEY_VK_ICD) && spawnSync("sh", ["-c", "command -v herdr-app"]).status === 0;
const sandboxes = () => new Set(readdirSync("/var/tmp").filter((n) => n.startsWith("herdr-app-hvj-")));

test("a mod that cannot be installed leaves no sandbox folder behind", { skip: !canRun && "needs Linux and the dev shell" }, async () => {
  const before = sandboxes();
  const env = { ...process.env, XDG_RUNTIME_DIR: "/tmp", HERDR_VOICE_DEV_DIR: "/nonexistent/.dev" };
  await assert.rejects(Herdr.start([{ name: "missing", dir: "/nonexistent/mod" }], env), /ENOENT/);
  assert.deepEqual([...sandboxes()].filter((n) => !before.has(n)), []);
});

test("two sandboxes started at once, as by journey runs in two working trees, share nothing", { skip: !canRun && "needs Linux and the dev shell", timeout: 180_000 }, async () => {
  const base = mkdtempSync("/tmp/hvt-");
  const mods = [{ name: "journey-sample", dir: join(repoRoot, "scripts/journeys/sample/mod") }];
  // Each working tree has its own dev folder and runtime folder (scripts/dev.ts).
  const envs = ["a", "b"].map((w) => {
    const run = join(base, w);
    mkdirSync(run, { mode: 0o700 });
    return { ...process.env, XDG_RUNTIME_DIR: run, HERDR_VOICE_DEV_DIR: join(base, `${w}-dev`) };
  });
  const started = await Promise.allSettled(envs.map((env) => Herdr.start(mods, env, { isolate: true })));
  const sandboxes = started.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  try {
    for (const r of started) if (r.status === "rejected") throw r.reason;
    const [a, b] = sandboxes;
    const display = (h: Herdr) => readFileSync(join(h.root, "display"), "utf8").trim();
    const differ = (what: string, f: (h: Herdr) => unknown) => assert.notEqual(f(a), f(b), `the two sandboxes share ${what}`);
    differ("a folder", (h) => h.root);
    differ("an X display", display);
    differ("a runtime folder", (h) => h.runtime);
    // Each core's socket is in its sandbox's runtime folder, named after the sandbox.
    for (const [h, other] of [[a, b], [b, a]]) {
      const cores = readdirSync(join(h.runtime!, "herdr-core"));
      assert.ok(cores.includes(`herdr-app-${h.name}.sock`), `${h.name}: its core socket; found ${cores.join(", ")}`);
      assert.ok(!cores.some((f) => f.includes(other.name)), `${h.name}: no socket of ${other.name}`);
    }
    // Each window is on its own display, with its own Weston socket and core.
    for (const h of sandboxes) {
      assert.match(display(h), /^:\d+$/);
      assert.ok(existsSync(join(h.env.XDG_RUNTIME_DIR!, `herdr-app-${h.name}`)), `${h.name}: its Weston socket is in its runtime folder`);
      assert.equal((await h.status()).layout, "journey");
    }
    // A terminal opened in one sandbox is in its core only.
    const { terminal } = (await a.do("space.new", { name: "only-a", argv: ["sh", "-c", "echo only-in-a; sleep 60"] })) as { terminal: string };
    await a.waitFor(async () => (await a.terminalText(terminal)).includes("only-in-a"), 15_000, "the terminal in sandbox a");
    assert.doesNotMatch(await b.terminalText(terminal).catch((e: Error) => e.message), /only-in-a/);
    assert.doesNotMatch(await b.hc(["ls", "--all"]), /only-a/);
    // Both windows can be captured at once, each from its own display.
    await Promise.all(sandboxes.map((h) => h.shot(join(h.root, "settled.png"))));
  } finally {
    await Promise.all(sandboxes.map((h) => h.stop()));
    rmSync(base, { recursive: true, force: true });
  }
});

/** `settle` with frames from a list (by capture) and a clock that each capture advances by `captureMs`. */
async function settleOver(frames: string[], captureMs: number, options = {}) {
  const dir = mkdtempSync("/tmp/hvt-settle-");
  let t = 0;
  let n = 0;
  const deps = { now: () => t, sleep: async (ms: number) => void (t += ms), explain: (a: string, b: string) => `${readFileSync(a, "utf8")} -> ${readFileSync(b, "utf8")}` };
  const capture = async (file: string) => {
    t += captureMs;
    writeFileSync(file, frames[Math.min(n++, frames.length - 1)]);
  };
  const file = join(dir, "01-step.png");
  try {
    const error = await settle(capture, file, options, deps).then(() => null, (e: Error) => e.message);
    return { error, captures: n, last: readFileSync(file, "utf8"), left: readdirSync(dir).sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a screenshot waits until the frame stopped changing, also when each capture is slow", async () => {
  const r = await settleOver(["a", "b", "c", "c", "c"], 2_000);
  assert.deepEqual(r, { error: null, captures: 5, last: "c", left: ["01-step.png"] });
  // Fast captures: three identical ones are not enough until they span quietMs.
  assert.equal((await settleOver(["a", "a"], 10, { intervalMs: 100, quietMs: 750 })).captures, 8);
});

test("a window that never stops changing fails at the ceiling, naming how often it changed, with its last frame", async () => {
  const frames = Array.from({ length: 200 }, (_, i) => `frame ${i % 2}`);
  const r = await settleOver(frames, 500, { timeoutMs: 20_000 });
  assert.match(r.error ?? "", /did not settle within 20000 ms: the frame changed \d+ times, last \d+ ms after the first capture; the last change: frame [01] -> frame [01]$/);
  assert.match(r.last, /^frame [01]$/);
  assert.deepEqual(r.left, ["01-step.png"]);
});
