# herdr-voice

herdr-voice is a [Herdr App](https://github.com/herdrdev/herdr-app) mod for voice dictation. Click the mic or
press a key, speak, and the text lands in the agent's input box in the pane you started in. It is not sent; you
press Enter yourself. The mod uses [Earful](../earful/README.md) to record and transcribe, on your machine.

![herdr-voice: press a key, speak, and the text appears in the agent's prompt, unsent](docs/demo.gif)

## Install

Install, NixOS and uninstall: the [root README](../../README.md#install).

## First run

The palette's "Voice: setup" opens setup, also to run it again. On a fresh install it is the one entry that works:
Herdr runs the mod's other entries only once something of the mod runs. After that, until setup has ended, they open
setup too.

![Setup: five steps, starting with installing the dictation service](docs/setup.png)

Setup uses the `earful` on your PATH when its version fits. Otherwise it installs the Earful release the mod pins,
checked against its SHA-256, into `~/.local/share/earful/`, without root and without touching PATH. The key it adds
goes into your `keys.json` and never replaces a key you use.

## The key and the palette

Ctrl+Space starts a dictation in the focused terminal and, pressed again, finishes it. To change the key, use
"Toggle key" in the settings, or edit your own `keys.json` (section `global`); the mod's commands are
`herdr-voice.toggle` ("Voice: start/stop dictation" in the palette), `herdr-voice.cancel` and `herdr-voice.popup`.

The mic sits at the bottom right of the terminal area. It is optional: without it, the key still dictates, and the
dictation's progress and messages show in the same spot.

What it writes, and how to undo it:
- **Your own layouts:** one invisible float (`herdr-voice-mic`) in `layouts/<name>.json` in herdr's folder. "Not
  here" takes it out and keeps it out until you choose "Add the mic" in that layout.
- **Herdr's "Terminals" and "Herdr 98"** take no changes, so herdr shows a copy of them instead, with the spot:
  "Terminals + key" (`layouts/terminals-herdr-voice.json`). It is written once and then left as you make it. To remove it,
  choose "Not here" there, then delete the file.
- **Herdr's own "Herdr"** gets no spot: herdr's "next layout" starts from it, and a copy would make it skip
  layouts. There the key still dictates, and herdr's notifications show its progress instead: no level meter or
  countdown, and they appear where herdr puts notifications. Use "Add the mic" ("Herdr + mic",
  `layouts/main-herdr-voice.json`; `-2` and on when that name is taken) for the mic and its spot. To stop this, run
  "Voice: no mic spot in this layout" from the palette there; "Add the mic" undoes it.
In a layout said "Not here" to, "Voice: start/stop dictation" and "Voice: settings" open the settings, which say
the layout has no mic and offer "Add the mic". A layout herdr starts on that never had a copy of the mod has no spot
yet, and there herdr answers those entries with an unknown command: use "Voice: setup", whose mic step adds the
mic. "Voice: uninstall" removes all of it.

## When a note's button is not enough

Most notes carry a button that fixes them. When it doesn't, or a note has none (if setup installed Earful, `earful`
is `~/.local/share/earful/bin/current/earful`):

| Note | What to do |
|---|---|
| No speech model installed | `earful models install base --wait` |
| Couldn't start dictation, Couldn't start Earful, Couldn't reach Earful | `earful status` shows why. |
| This Earful can't type into herdr | "Run setup again" in the settings; it offers "Update Earful". |

A dot on the mic: accent, setup is not finished; warning, a result was kept (open the popup); error, the last attempt
failed.

## The popup

"Voice: settings", a note's Show button, or a right-click on the mic opens it: the last result and Earful's
settings. Changes apply to the next dictation; "Run on" applies once Save has restarted Earful.

![The popup: the last result with Copy and Insert again, then the settings](docs/settings.png)

## Privacy

Audio is recorded, transcribed on your machine and dropped; it is never stored or sent. The mod talks only to
Earful on `127.0.0.1`. Setup downloads Earful (from this project's GitHub release) and a model (from Hugging Face),
once. See [Earful's privacy notes](../earful/README.md#privacy).

## More

- Fit and design: [`docs/architecture.md`](../../docs/architecture.md); changing the mod:
  [CONTRIBUTING.md](CONTRIBUTING.md).
- [`RECIPE.md`](RECIPE.md) describes the mod for the herdr.dev gallery: what it looks like, what it does and what it
  needs. You don't need it to install the mod.
- The whole project: the [root README](../../README.md).
