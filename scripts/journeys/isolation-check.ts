// Run by `just journey-run` before the journeys (scripts/journeys/run.ts), not by `just test`: it starts two
// herdr-apps, which the pre-push hook should not pay for twice. Two sandboxes started at once, as by journey runs
// in two working trees, must share nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import { Herdr, waitMs } from "./lib/herdr.ts";

test("two sandboxes started at once, as by journey runs in two working trees, share nothing", { timeout: 600_000 }, async () => {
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
    await a.waitFor(async () => (await a.terminalText(terminal)).includes("only-in-a"), waitMs, "the terminal in sandbox a");
    assert.doesNotMatch(await b.terminalText(terminal).catch((e: Error) => e.message), /only-in-a/);
    assert.doesNotMatch(await b.hc(["ls", "--all"]), /only-a/);
    // Both windows can be captured at once, each from its own display.
    await Promise.all(sandboxes.map((h) => h.shot(join(h.root, "settled.png"))));
  } finally {
    await Promise.all(sandboxes.map((h) => h.stop()));
    rmSync(base, { recursive: true, force: true });
  }
});
