// The palette's entries (mod/lib/palette.js; herdr-app-ui spec "Palette entries name setup").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { commandAction } from "../../mod/lib/palette.js";

test("Voice: setup and Voice: uninstall always open their dialogs", () => {
  for (const setupDone of [false, true]) {
    assert.equal(commandAction("setup", { setupDone }), "setup");
    assert.equal(commandAction("uninstall", { setupDone }), "uninstall");
  }
});

test("before setup has ended, the other commands open setup instead of failing (the owner's Voice: settings)", () => {
  for (const command of ["popup", "cancel", "act", "not-here"]) {
    assert.equal(commandAction(command, { setupDone: false }), "setup", command);
    assert.equal(commandAction(command, { setupDone: true }), null, command);
  }
});

test("before setup, start/stop goes to the mic (setup's practice), and opens setup where no mic runs", () => {
  assert.equal(commandAction("toggle", { setupDone: false, mic: true }), null);
  assert.equal(commandAction("toggle", { setupDone: false, mic: false }), "setup");
  assert.equal(commandAction("toggle", { setupDone: true }), null);
  assert.equal(commandAction("journey-ready", { setupDone: false }), null, "unknown commands stay ignored");
});
