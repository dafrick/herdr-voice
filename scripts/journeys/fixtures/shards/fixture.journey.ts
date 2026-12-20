// Two paths of one journey, as journey.ts records them: a shared first step, then one step each, each with a
// screenshot. SHARD_FIXTURE_SHARED_IN_B colours path B's shared step (default the same as A's), so a test can make
// the shared step differ between the two paths; SHARD_FIXTURE_FAIL_B makes path B fail after its steps.
import { test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { annotationType, shotPrefix } from "../../journey.ts";

const step = async (id: string, title: string, colour: string, branch?: string) => {
  const info = test.info();
  const file = info.outputPath(`${id}.png`);
  const r = spawnSync("magick", ["-size", "40x30", `xc:${colour}`, file]);
  if (r.status !== 0) throw new Error(`magick: ${r.stderr}`);
  await info.attach(`${shotPrefix}${id}`, { path: file, contentType: "image/png" });
  info.annotations.push({ type: annotationType, description: JSON.stringify({ id, kind: "note", title, checks: [], ...(branch ? { branch } : {}) }) });
};

test.describe("Fixture: two paths", () => {
  test("A", async () => {
    await step("start", "Both paths start here", "grey");
    await step("a", "Path A", "red", "a");
  });
  test("B", async () => {
    await step("start", "Both paths start here", process.env.SHARD_FIXTURE_SHARED_IN_B || "grey");
    await step("b", "Path B", "blue", "b");
    if (process.env.SHARD_FIXTURE_FAIL_B) throw new Error("path B fails, as SHARD_FIXTURE_FAIL_B asks");
  });
});
