import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { untilExit } from "./earful.ts";

test("a child a signal ended counts as exited, so stop does not wait for it", async () => {
  const child = spawn("sh", ["-c", "kill -KILL $$"]);
  await once(child, "exit");
  assert.equal(child.exitCode, null);
  assert.equal(await untilExit(child), true);
});

test("a child that exits with a code counts as exited", async () => {
  const child = spawn("sh", ["-c", "exit 3"]);
  assert.equal(await untilExit(child), true);
  assert.equal(child.exitCode, 3);
});
