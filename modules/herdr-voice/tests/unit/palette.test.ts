// The palette's "Voice: start or finish" (mod/lib/palette.js; herdr-app-ui spec "Palette entries").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { paletteStart } from "../../mod/lib/palette.js";

test("before setup, with no copy of the mic, start or finish opens setup (rc.1 UX trial)", () => {
  assert.equal(paletteStart({ setupDone: false, mic: null }), "setup");
});

test("start or finish goes to the mic in the layout, shown or key only, whether setup has ended or not", () => {
  for (const setupDone of [true, false]) {
    assert.equal(paletteStart({ setupDone, mic: "shown" }), "toggle");
    assert.equal(paletteStart({ setupDone, mic: "hidden" }), "toggle");
  }
});

test("after setup, in a layout without the mic, start or finish opens the settings, which can add it", () => {
  assert.equal(paletteStart({ setupDone: true, mic: null }), "settings");
});
