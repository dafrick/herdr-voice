## ADDED Requirements

### Requirement: Uninstall from the palette
The system SHALL offer "Voice: uninstall" in the palette. It SHALL ask once, with the question "Also delete Earful,
its speech models and its log?" (no by default), then remove what the mod made, say what it removed and what it left, and
delete the mod's own folder last. A copy of a layout shown when it runs SHALL first give way to the layout the
person used before.

#### Scenario: Uninstall, keeping the models
- **GIVEN** setup has ended with "Add the mic" on herdr's "Herdr" and Earful installed by setup
- **WHEN** the person runs "Voice: uninstall", keeps the answer no and confirms
- **THEN** the shown layout is "Herdr" again, `layouts/main-herdr-voice.json`, the toggle key's line and the mod's
  folder are gone, the Earful service is stopped, and Earful's folders remain

#### Scenario: Uninstall, deleting everything
- **WHEN** the person answers yes and confirms
- **THEN** Herdr's home is as it was before setup, except for herdr's own bookkeeping, and Earful's data and config
  folders are gone

#### Scenario: Esc while it removes
- **WHEN** the person presses Esc while the dialog says "Removing"
- **THEN** the dialog stays open and the uninstall goes on to its report

#### Scenario: An uninstall that never ended
- **GIVEN** herdr quit while "Voice: uninstall" ran
- **WHEN** the person installs the mod again and opens setup
- **THEN** the mod works: nothing of the stopped uninstall keeps it off

### Requirement: Uninstall removes only what is the mod's
Uninstall SHALL remove: `keys.json` bindings to `herdr-voice.*` commands (and a `global` section setup created, once
empty); layout copies the mod made, of this version or an older one, recognised by the `herdr-voice-mic` float or
the copy's title; their `layouts.<name>` entries in `settings.json`, and stale entries of copy names whose file is
gone; the mic's float in the person's own layouts; and the Earful service if setup installed it.

#### Scenario: A layout that only looks like ours
- **GIVEN** a layout `main-mic.json` without the mic float and without the copy's title
- **WHEN** the person uninstalls
- **THEN** that layout and its options stay

### Requirement: Uninstall keeps the person's files and Earful
Uninstall SHALL write `keys.json`, `settings.json` and layouts only if unchanged since read, keeping the rest of each
file as it was. Asked to, it SHALL delete Earful's data and config folders, and never an `earful` on PATH, which the
dialog and the report name as the person's.

#### Scenario: A file changed meanwhile
- **GIVEN** a copy's layout file changes after uninstall read it
- **WHEN** uninstall comes to delete it
- **THEN** the file stays and the report says to remove it by hand

### Requirement: Layout copies with names that never fail
Setup and "Add the mic" SHALL copy herdr's own layouts to `<layout>-herdr-voice`. When that name is the mod's copy
they SHALL use it; when only stale options of a copy the mod recorded hold it, they SHALL clear those and use it;
when anything else holds it, they SHALL use `<layout>-herdr-voice-2`, `-3`, … They SHALL never stop with herdr's
"already has layout options" error.

#### Scenario: Reinstall after a manual uninstall
- **GIVEN** `settings.json` still holds `layouts.main-mic` from an older install deleted by hand, and
  `layouts.main-herdr-voice` that the mod has no record of, both without their layout files
- **WHEN** the person runs setup and chooses "Add the mic" on "Herdr"
- **THEN** the mic is added in a copy `main-herdr-voice-2`, with no error

### Requirement: Older copies keep working
Copies made by older versions (`<layout>-mic`, `<layout>-key`) SHALL keep working as the mod's copies: "Add the mic"
on their layout uses them, and a switch to herdr's layout shows them.

#### Scenario: A 0.1.4 copy without the mic
- **GIVEN** a copy `main-mic` titled "Herdr + mic" without the mic, and herdr shows "Herdr"
- **WHEN** the person adds the mic in setup
- **THEN** herdr shows `main-mic` with the mic

## MODIFIED Requirements

### Requirement: Palette entries
The system SHALL add palette entries, each titled with "Voice: " first: "Voice: setup", "Voice: start/stop
dictation", "Voice: cancel", "Voice: settings", "Voice: press the message's button" (the button of the note shown),
"Voice: no mic spot in this layout" (Not here) and "Voice: uninstall". "Voice: setup" SHALL open setup, also after
setup has ended, to run it again, without a copy of the mod in the layout; after setup has ended, opening it SHALL
change nothing until the person runs a step. "Voice: start/stop dictation" SHALL run `herdr-voice.toggle`, as the key
does. The other entries reach a copy of the mod that runs; herdr shows its "unknown command" note where none runs,
which the mod SHALL keep to a fresh install before setup has opened and a layout that never had a copy of the mod.

#### Scenario: From the palette
- **GIVEN** setup has ended and the shown layout has the mic (or the hidden copy)
- **WHEN** the person opens the palette, types "voice" and runs "Voice: start/stop dictation"
- **THEN** the entries are offered, and dictation starts in the focused terminal, or finishes

#### Scenario: Before setup
- **GIVEN** setup has been opened once and closed before it ended
- **WHEN** the person runs "Voice: settings" or "Voice: start/stop dictation"
- **THEN** setup opens, not herdr's error

#### Scenario: A layout said "Not here" to
- **GIVEN** setup has ended, and the person chose "Not here" in the shown layout
- **WHEN** the person runs "Voice: start/stop dictation" or "Voice: settings"
- **THEN** the settings open and say the layout has no mic, with "Add the mic"
- **AND** "Voice: uninstall" opens the uninstall dialog there
- **AND** a mic in another herdr window or layout never takes the entry

#### Scenario: Setup from the palette
- **WHEN** the person types "Voice" in the palette
- **THEN** "Voice: setup" is offered, and running it opens setup

#### Scenario: Setup opened and closed after it ended
- **GIVEN** setup has ended
- **WHEN** the person runs "Voice: setup" and presses Esc
- **THEN** setup has still ended: "Voice: settings" opens the settings

#### Scenario: Fresh install
- **GIVEN** the mod was just installed and nothing of it has run
- **WHEN** the person runs any entry but "Voice: setup"
- **THEN** herdr shows its "unknown command" note; "Voice: setup" works
