// The palette's "Voice: start or finish" (herdr-app-ui spec "Palette entries", rc.1 UX trial). herdr-app 0.1.21
// delivers `herdr-voice.<command>` only to copies of the mod that run, and before setup (`"place": "none"`) or in a
// layout without the mic there is none: the palette then fails with a developer's error. `mod.open` always works, so
// the entry opens the popup without a section, and the popup decides here what to do. Plain JavaScript without
// herdr imports, so Node tests it (tests/unit/palette.test.ts).

/**
 * What "Voice: start or finish" does: `setup` until setup has ended (`setupDone`), `toggle` (forwarded to the mic,
 * which starts or finishes) when a copy of the mic is in the shown layout (`mic`: `shown` or `hidden`, from
 * placement.js `micIn`) or runs as the mod's window on "Herdr" (`window`), else `settings`, which offer "Add the mic". During setup's practice (`practice`: its hold
 * is armed) the mic takes it too, as it takes the key, and starts the practice dictation.
 */
export function paletteStart({ setupDone, mic, practice = false }) {
  // Setup's practice waits for the key or a click on the mic: the entry does the same (review of #51).
  if (practice && mic) return "toggle";
  if (!setupDone) return "setup";
  return mic ? "toggle" : "settings";
}
