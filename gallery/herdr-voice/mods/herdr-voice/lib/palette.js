// The palette's entries (herdr-app-ui spec "Palette entries name setup", add-uninstall design 6). herdr-app 0.1.21
// runs an app command from the palette at any time, but delivers `herdr-voice.<command>` only to copies of the mod
// that run, and `mod.open` takes no argument but the mod's name. So "Voice: setup" is `mod.open`, the one entry that
// works on a fresh install, and the popup it opens is always setup. The others are the mod's commands; until setup
// has ended, a copy that gets one opens setup instead (the mic still dictates on `toggle`). Plain JavaScript without
// herdr imports, so Node tests it (tests/unit/palette.test.ts).

/**
 * What a copy of the mod does with `command` before or after setup: `setup` (open setup), `uninstall` (open the
 * uninstall dialog), or null (its usual handling). `setup` and `uninstall` always open their dialogs; before setup
 * has ended (`setupDone` false), the settings, cancel, the message's button and "Not here" open setup, while the
 * toggle goes on to the mic (`mic`: a copy that dictates, the mic or the hidden copy), which starts setup's practice
 * or opens setup itself when Earful or a model is missing. A copy that is no mic (the listener) opens setup for it.
 */
export function commandAction(command, { setupDone, mic = true }) {
  if (command === "setup") return "setup";
  if (command === "uninstall") return "uninstall";
  if (setupDone) return null;
  if (command === "toggle") return mic ? null : "setup";
  return ["popup", "cancel", "act", "not-here"].includes(command) ? "setup" : null;
}

/**
 * What the listener does with `command` (main.js Listener, add-uninstall design 6), where no mic answers: before setup
 * has ended, as commandAction for a copy that is no mic; after it, in a layout said "Not here" to, start/stop and the
 * settings open the settings with 0.1.4's "This layout has no mic" note and "Add the mic" (`settings`), and uninstall
 * its dialog. The rest need a mic and stay ignored.
 */
export function listenerAction(command, { setupDone }) {
  if (!setupDone) return commandAction(command, { setupDone: false, mic: false });
  if (command === "toggle" || command === "popup") return "settings";
  return commandAction(command, { setupDone: true });
}
