// The throttle for live-level redraws (mod/lib/redraw.js).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { LEVELS_MS, Redraw } from "../../mod/lib/redraw.js";

test("levels at 10 a second redraw 5 times a second, and the last level is always drawn (#47)", () => {
  let t = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const r = new Redraw(LEVELS_MS, () => t);
  let draws = 0;
  const draw = () => draws++;
  const after = (ms: number, fn: () => void) => timers.push({ at: t + ms, fn });
  for (; t < 1000; t += 100) {
    for (const due of timers.filter((x) => x.at <= t)) {
      timers.splice(timers.indexOf(due), 1);
      due.fn();
    }
    r.request(draw, after);
  }
  assert.equal(draws, 5);
  assert.equal(timers.length, 1, "the level that came too soon waits for one trailing redraw");
  t = 2000;
  timers.pop()!.fn();
  assert.equal(draws, 6);
});
