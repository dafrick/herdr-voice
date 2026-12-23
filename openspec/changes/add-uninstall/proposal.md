# Proposal

## Why

The owner reinstalled herdr-voice 0.1.4 from the gallery after deleting it by hand, as the README said, and hit
three problems:

1. Setup's "Add the mic" failed with herdr-app's "main-mic already has layout options in settings.json. Choose
   another name." `layout.clone` copies a layout's options into `settings.json` under `layouts.<new name>`;
   deleting the copy's file leaves them, and herdr refuses a clone onto a name with saved options. Herdr has no
   uninstall standard or hook for mods, only "delete the folder", so nothing cleans them up.
2. "Voice: start or finish" is not recognisable as the way into setup. The owner tried "Voice: settings" first,
   which failed with herdr's note instead of opening setup.
3. Uninstalling by hand is a list of steps that is easy to get wrong, and it missed the `settings.json` entries.

## What Changes

- **"Voice: uninstall"**: a palette command. It asks once, with the question "Also delete Earful and its speech
  models?", then removes what setup and the settings made: the toggle key's line in `keys.json`, the layout copies
  and their `layouts.<name>` options in `settings.json`, the mic in the person's own layouts, Earful's service and
  (if asked) its folders, and last the mod's own folder. It switches away from a copy it deletes, cleans up the
  copies of older versions too, says what it removed, and never touches a layout or an `earful` that is not the
  mod's.
- **Layout copies get unique names that never fail**: `<layout>-herdr-voice`, else `<layout>-herdr-voice-2`, `-3`,
  … when the name is taken by something not ours (a layout file or saved options). Copies of older versions
  (`main-mic`, `terminals-key`, …) keep working.
- **Palette**: "Voice: setup" (always opens setup); "Voice: start or finish" becomes "Voice: start/stop
  dictation" (`herdr-voice.toggle`, the key's command); while setup has not ended, the mod's palette commands open
  setup instead of failing, wherever a copy of the mod runs.
- The mod keeps a record of what it made (a manifest) in herdr's shared state.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `herdr-voice/herdr-app-ui`: uninstall, copy names, the palette entries.

## Impact

- Mod: `mod.json` palette, `main.js` (commands, a listener before setup), `popup.js` (the uninstall dialog),
  `lib/placement.js` (names), new `lib/manifest.js` and `lib/uninstall.js`, `lib/palette.js`; unit tests and a new
  journey (`uninstall.journey.ts`); existing journeys that open setup from the palette.
- Docs: root README "Uninstall", the mod's README and RECIPE.md, the change log.
