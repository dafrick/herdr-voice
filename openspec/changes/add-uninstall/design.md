# Design

## Context

Herdr (herdr-app 0.1.21) has no uninstall for mods: its guide says only that mods live in `mods/<name>/`. What a mod
can use: `readTextFile`/`writeTextFile` (the write only if the file still holds the text read), `exec` (programs, so
`rm`), `shared`/`setShared` (state every mod sees, persisted in `shared.json`), `localStorage` (per mod and props,
in `data/<mod>/store-<hash>.json`), `run(command)`. There is no command to reload or remove a mod. A palette entry
runs either an app command (with only its declared arguments: `mod.open` takes only `name`, and rejects any other)
or `<mod>.<command>`, which reaches only copies that run; before setup none runs, and herdr answers "unknown
command … need the mod loaded". Tried in a sandbox (herdr-app 0.1.21):

- Deleting a mod's folder while one of its overlays runs leaves the old code running and herdr reports "reloading
  … does not exist" in `status`. Deleting it right after the mod closed its last overlay reports nothing, and the
  palette's entries and `mod.open` are gone at once: herdr reloads mods live, so no restart is needed.
- `setShared(key, null)` keeps the key with `null`; a mod cannot remove a key from `shared.json`.
- A mod with `"place"` other than `"none"` gets no copy on herdr's own layouts either; nothing of a mod runs until
  something opens it.

## Decisions

### 1. The manifest is in herdr's shared state

What setup and the settings made is recorded under the shared key `herdr-voice.installed` (`lib/manifest.js`):
the copies made (name and the layout copied), the person's layouts given the mic float, the keys bound (and
whether setup made the `global` section), whether the mod installed Earful, and the layout shown before the first
copy. Shared state, because it outlives the mod's folder being replaced by an update from the gallery (a file in
the folder would not), every copy of the mod reads the same value (`localStorage` is per mod and props, so the
popup and the mic would see different stores), and the mod already keeps `herdr-voice.setup-done` there.

The manifest is a help, not the authority: installs of 0.1.4 and older have none, and a person may have changed
things since. What is removed is decided by content (decision 3).

### 2. Copy names: `<layout>-herdr-voice`, then `-2`, `-3`, …

`lib/placement.js` `copyFor` picks the name. `<layout>-herdr-voice` is used when its file is the mod's copy
(decision 3); when there is no file but `settings.json` holds `layouts.<name>` and the manifest records the name as
a copy the mod made, those options are removed first (an edit of `settings.json` as in decision 4) and the name
is used; otherwise the first `<layout>-herdr-voice-<n>` (n ≥ 2) free of both a layout file and saved options. So
herdr's "already has layout options" can no longer happen. One copy per layout: the float's `hidden` prop says
whether it shows the mic; its title still says "+ mic" or "+ key".

The owner asked for `herdr-voice-<layout>`; the name puts the mod's name after the layout's instead. herdr's "next
layout" (`layout.switch` without a name) goes through `layouts/` as main first, then by name (herdr-app
`window.rs` `layout_names`), and the mod shows its copy in place of Terminals and Herdr 98. A copy must sort right
after its layout, as `terminals-key` did, or the next layout after it is the wrong one: with
`herdr-voice-terminals` the order is main, herdr-voice-terminals, journey, terminals, …, so the next layout after
the copy shown for Terminals is the one after `herdr-voice-terminals`, and "next layout" goes round two layouts for
ever (the J1.8 journey "Every layout in turn" fails so). `terminals-herdr-voice` sorts right after `terminals` and
still names the mod.

Older copies (`main-mic`, `main-key`, `terminals-mic`, …) are left where they are and still count as the mod's
(`isCopy`): renaming them would move their options and saved clicks and could switch the person's layout under
them. Uninstall removes them (decision 3).

### 3. What is the mod's

- A **copy** is a layout whose name is one of the copy names (`<built-in>-herdr-voice[-n]`, `<built-in>-mic`,
  `<built-in>-key`) and whose content is the mod's: it holds a float of the mod (`content.mod: "herdr-voice"`), or
  its title is the copy title ("Herdr + mic", "Terminals + key", …). A layout with such a name and neither is the
  person's and stays.
- A **float** is a block with `content.mod: "herdr-voice"`; in the person's own layouts it is removed (no one else
  places this mod), the rest of the layout kept.
- A **binding** is a `keys.json` entry whose action starts with `herdr-voice.`: nothing can run it once the mod is
  gone, so it goes whoever wrote it. A `global` section the manifest says setup created goes when it is left empty.
- **Options**: `layouts.<name>` in `settings.json` for each copy removed, and for copy names (as above) whose
  layout file is gone, which only a copy deleted by hand leaves and which would only block a later clone.
- **Earful**: the copy in `$XDG_DATA_HOME/earful/bin/` is the mod's (only the mod installs there, ADR 0016); an
  `earful` on PATH (a Nix profile, a package) is the person's and is never removed; the dialog says so. The folders
  deleted on "yes" are `$XDG_DATA_HOME/earful/` (the mod's install and every model) and `$XDG_CONFIG_HOME/earful/`
  (Earful's settings), resolved by the shell as Earful resolves them; the service is stopped first (`service stop
  --now`, with the mod's copy, else the one on PATH), as it reads from them. Answering no stops the service only if
  the mod installed it.

### 4. Edits keep the person's files

`keys.json` and `settings.json` are edited as text: the member is cut out with its comma and nothing else
changes. The result must parse to exactly the old value without the member, else the file is written as
`JSON.stringify(value, null, 2)` (still only the member removed). Every write passes the text read as `expected`,
so a file changed meanwhile is read again and the edit made again, once; a second refusal is reported and the file
left alone. Layout files are written as the mod always writes them (`JSON.stringify(tree, null, 2)`), only for the
person's layouts that hold the float. Copies are deleted with `rm -f` right after they were read and found the
mod's.

### 5. Order, and the mod's own folder

1. Ask. 2. If the shown layout is a copy to remove, switch to the layout shown before (manifest), else the layout
copied, and wait for herdr to show it. 3. Close the mod's kept window on "Herdr" (`herdr-voice.uninstalling` in
shared state: the window closes itself). 4. `keys.json`, layouts, `settings.json`. 5. Earful. 6. Clear the mod's
shared keys (`null`, decision Context). 7. The dialog shows what was removed and what stays, with "Close".

Closing it (Close, Esc or Enter) posts the same report as a herdr notification, starts `sh -c 'sleep 1; rm -rf --
"$1"'` on the mod's folder and closes the dialog: the folder goes a second after the mod's last copy has closed,
which herdr takes without an error, and herdr drops the palette entries at once. No restart is asked for; none is
needed. The folder is `appHome()/mods/herdr-voice`, checked to end in `/mods/herdr-voice` before it is used.

Alternative: delete the folder while the dialog is open. Rejected: herdr then reports a reload error until the
dialog closes (tried).

### 6. The palette

- "Voice: setup" is `mod.open`: the only kind of entry herdr runs when no copy of the mod runs, so it works on a
  fresh install. The popup opened without a section is setup, before and after setup has ended. After it, setup shows
  its steps as "Run setup again" does, but `herdr-voice.setup-done` stays true until the person runs a step
  (`SetupFlow.proceed`): Esc changes nothing. Its words leave out "dictate", "talk" and "start", which belong to
  "Voice: start/stop dictation".
- "Voice: start/stop dictation" is `herdr-voice.toggle`, the key's command. Herdr allows one `mod.open` entry per
  mod (`mod.open` takes no other argument, and duplicate command and argument pairs are skipped), and setup is the
  one a person must find. This replaces design 23 of add-voice-dictation for this entry; the MODIFIED "Palette
  entries" says what now happens (the delta modifies a spec add-voice-dictation still holds: it applies once that
  change is archived).
- A kept empty window, the listener (`view: "listener"`, main.js), answers the mod's commands where no mic runs, as
  herdr delivers `herdr-voice.<command>` only to copies that run:
  - Until setup has ended (key `herdr-voice-listener`): the popup opens it whenever it opens before then. `popup`,
    `cancel`, `act`, `not-here` and `toggle` open setup.
  - In a layout said "Not here" to (key `herdr-voice-listener-<layout>`; a key is global and opening it again
    replaces the window): `leaveOut` opens it in the person's layout before the hidden copy goes, and `keepSlot`, on
    its "Not here" return, in herdr's own layout it switched to. `toggle` and `popup` open the settings with 0.1.4's
    "This layout has no mic, so dictation can't start here" and "Add the mic"; the rest stay ignored. It closes when
    the layout is off the "Not here" list ("Add the mic").
  - Either way `uninstall` opens the uninstall dialog, and it closes while the mod is being uninstalled. It leaves a
    command to a copy of the mic as the leader picks the copy that acts (`copyAnswers`): one in the focused herdr
    window, or, with no window focused (`herdr-app do`), any; never to a mic in another window when its own has the
    focus. It has an entry in the copies' election too (`Leader` with `listener: true`, synced before each command,
    renewed on the heartbeat, released when it closes): a focused listener counts as another window's focus, so a
    mic in another window yields to it, and exactly one acts; listener entries never count as a copy of the mic. herdr reopens a kept window with its layout, so each stays with the layout it was opened in.
  - Being an overlay of the mod, it would make a journey's "the dialog closed" wrong; in a journey sandbox it says
    that it runs (`journey.shown.herdr-voice/listener`), and the journeys' `expectNoDialog` allows for it.
- Herdr limitation: nothing of the mod runs, so nothing can answer, on a fresh install before setup has opened and in
  a layout herdr starts on that never had a copy of the mod: there only "Voice: setup" works, and the other entries
  get herdr's note. A tab or pane opened for the mod from the palette (`tab.new {mod, props}`) could run a copy to
  answer, but it would take the focus and need to give it back; not tried, so not done.

### 6a. "Uninstalling" is a lease

`herdr-voice.uninstalling` makes the mod's kept windows close and keeps the keeper and the notifications on "Herdr"
off. A flag set to true would stay true if herdr quit mid-run, and a reinstall would be quietly broken. So its value
is the time it was last renewed: the dialog takes it when Uninstall is pressed and renews it every 15 s while open,
and it counts for 60 s (`uninstalling`). Setup clears a lease nobody renews. While it removes, the dialog takes every
key, as Esc reaching herdr would close it mid-run; closed before it ends anyway, it clears the lease and says to run
"Voice: uninstall" again.

### 7. Uninstall before setup

"Voice: uninstall" works whenever a copy runs, before setup too. With nothing recorded, it still finds an older
version's copies and floats by content.
