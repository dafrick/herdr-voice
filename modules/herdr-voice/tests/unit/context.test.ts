// The `cx` a herdr handler gets is valid only for that call: an `await` ends it, and using it later throws "cx is
// no longer valid" (gpui-kit.d.ts, `Context`). Work that awaits takes the `cx` of `cx.spawn`. rc.2 called Save,
// Copy and Insert again straight from their handlers, so on real hardware their "✓" timer threw after the call to
// Earful and the popup showed herdr's message. This test reads the mod's views and fails on an async method called
// with a handler's `cx`: every call to one must be awaited, or run in `cx.spawn` (or a helper that spawns).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mod = join(import.meta.dirname, "..", "..", "mod");

/** The lines of `file` that call one of its own async methods with a `cx` they did not get from `cx.spawn`. */
function staleCalls(file: string): string[] {
  const lines = readFileSync(join(mod, file), "utf8").split("\n");
  const asyncMethods = lines.flatMap((l) => /^ {2}async ([A-Za-z]+)\(/.exec(l)?.[1] ?? []);
  const problems: string[] = [];
  lines.forEach((line, i) => {
    for (const name of asyncMethods) {
      const call = new RegExp(`this\\.${name}\\((.*)`).exec(line);
      if (!call || !/\bcx\b/.test(call[1])) continue;
      const ok =
        // Awaited, or returned from an async method (`return this.cancel(cx)`), which its caller awaits.
        new RegExp(`(await|return) this\\.${name}\\(`).test(line) ||
        // Kept as a promise that callers await (`this.loading ??= this.connectAndLoad(cx, …)`).
        new RegExp(`(\\?\\?=|=) this\\.${name}\\(`).test(line) ||
        // Spawned: `cx.spawn(async (cx) => this.x(cx))`, main.js's and popup.js's `this.run(cx, (cx) => …)`, and
        // setup's buttons (`run: (cx) => …`), which setup runs in `cx.spawn`.
        /cx\.spawn\(async \(cx\) =>|this\.run\(cx, \(cx\) =>|\brun: \(cx\) =>/.test(line);
      if (!ok) problems.push(`${file}:${i + 1}: ${line.trim()}`);
    }
  });
  return problems;
}

for (const file of ["popup.js", "setup.js", "main.js"]) {
  test(`${file} never keeps a handler's cx across an await`, () => {
    assert.deepEqual(staleCalls(file), []);
  });
}
