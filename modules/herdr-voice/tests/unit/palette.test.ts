// The palette's "Voice: start or finish" (mod/lib/palette.js; herdr-app-ui spec "Palette entries").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { herdrWindowStarts, paletteStart } from "../../mod/lib/palette.js";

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

test("during setup's practice, start or finish goes to the mic, which starts the practice dictation (review of #51)", () => {
  assert.equal(paletteStart({ setupDone: false, mic: "shown", practice: true }), "toggle");
  assert.equal(paletteStart({ setupDone: false, mic: "hidden", practice: true }), "toggle");
  // No copy to take it: setup, as before.
  assert.equal(paletteStart({ setupDone: false, mic: null, practice: true }), "setup");
});

test("on “Herdr”, start or finish goes to the mod's window, which dictates there (design 24)", () => {
  assert.equal(paletteStart({ setupDone: true, mic: "window" }), "toggle");
});

test("only the toast mic in this window counts, on “Herdr” not left out with Not here (review of #76, 2)", () => {
  assert.equal(herdrWindowStarts({ layout: "main", optOut: [], activeCopy: true }), true);
  // A mic in another window is not this window's: the settings offer Add the mic, as before.
  assert.equal(herdrWindowStarts({ layout: "main", optOut: [], activeCopy: false }), false);
  assert.equal(herdrWindowStarts({ layout: "mine", optOut: [], activeCopy: true }), false, "only on Herdr");
  assert.equal(herdrWindowStarts({ layout: "main", optOut: ["main"], activeCopy: true }), false, "Not here");
  assert.equal(herdrWindowStarts({ layout: "main", optOut: null, activeCopy: true }), true);
});
