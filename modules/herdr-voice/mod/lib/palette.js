// The palette's "Voice: start or finish" (herdr-app-ui spec "Palette entries", rc.1 UX trial). herdr-app 0.1.21
// delivers `herdr-voice.<command>` only to copies of the mod that run, and before setup (`"place": "none"`) or in a
// layout without the mic there is none: the palette then fails with a developer's error. `mod.open` always works, so
// the entry opens the popup without a section, and the popup decides here what to do. Plain JavaScript without
// herdr imports, so Node tests it (tests/unit/palette.test.ts).

/**
 * What "Voice: start or finish" does: `toggle` (forwarded to the mic, which starts or finishes, or opens setup when
 * Earful or a model is missing, as the key does) when a copy of the mic is in the shown layout (`mic`: `shown` or
 * `hidden`, from placement.js `micIn`); else `setup` until setup has ended (`setupDone`), then `settings`, which
 * offer "Add the mic".
 */
export function paletteStart({ setupDone, mic }) {
  if (mic) return "toggle";
  return setupDone ? "settings" : "setup";
}
