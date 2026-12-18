// The palette's "Voice: start or finish" (mod/lib/palette.js; herdr-app-ui spec "Palette entries").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { paletteStart } from "../../mod/lib/palette.js";

test("before setup has ended, start or finish opens setup, mic or not (rc.1 UX trial)", () => {
  for (const mic of [null, "shown", "hidden"]) assert.equal(paletteStart({ setupDone: false, mic }), "setup");
});

test("after setup, start or finish goes to the mic in the layout, shown or key only", () => {
  assert.equal(paletteStart({ setupDone: true, mic: "shown" }), "toggle");
  assert.equal(paletteStart({ setupDone: true, mic: "hidden" }), "toggle");
});

test("after setup, in a layout without the mic, start or finish opens the settings, which can add it", () => {
  assert.equal(paletteStart({ setupDone: true, mic: null }), "settings");
});
