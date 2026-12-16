import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { Herdr } from "./herdr.ts";

const canRun = process.platform === "linux" && Boolean(process.env.EARFUL_JOURNEY_VK_ICD) && spawnSync("sh", ["-c", "command -v herdr-app"]).status === 0;
const sandboxes = () => new Set(readdirSync("/var/tmp").filter((n) => n.startsWith("herdr-app-hvj-")));

test("a mod that cannot be installed leaves no sandbox folder behind", { skip: !canRun && "needs Linux and the dev shell" }, async () => {
  const before = sandboxes();
  const env = { ...process.env, XDG_RUNTIME_DIR: "/tmp", HERDR_VOICE_DEV_DIR: "/nonexistent/.dev" };
  await assert.rejects(Herdr.start([{ name: "missing", dir: "/nonexistent/mod" }], env), /ENOENT/);
  assert.deepEqual([...sandboxes()].filter((n) => !before.has(n)), []);
});
