## ADDED Requirements

### Requirement: Uninstall from the palette
The system SHALL offer "Voice: uninstall" in the palette. It SHALL ask once, with the question "Also delete Earful
and its speech models?" (no by default), then remove what the mod made, say what it removed and what it left, and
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

### Requirement: Palette entries name setup
The system SHALL offer "Voice: setup", which opens setup, also after setup has ended, to run it again, and works
without a copy of the mod in the layout. "Voice: start/stop dictation" SHALL run `herdr-voice.toggle`, as the key
does. Until setup has ended, the mod's other palette entries SHALL open setup wherever a copy of the mod runs,
including the empty window the mod keeps from setup's first opening until setup ends.

#### Scenario: Settings before setup
- **GIVEN** setup has been opened once and closed before it ended
- **WHEN** the person runs "Voice: settings"
- **THEN** setup opens, not herdr's error

#### Scenario: Setup from the palette
- **WHEN** the person types "Voice" in the palette
- **THEN** "Voice: setup" is offered, and running it opens setup
