# herdr-voice

herdr-voice is a [Herdr App](https://github.com/herdrdev/herdr-app) mod for voice dictation. Click the mic or
press a key, speak, and the text lands in the agent's input box in the pane you started in. It is not sent; you press Enter yourself. The mod uses [Earful](../earful/README.md) to record and transcribe, on your machine.

![herdr-voice: press a key, speak, and the text appears in the agent's prompt, unsent](docs/demo.gif)

Status: in development. The first pre-release, 0.1.0-rc.1, is prepared but not published yet, so there is no zip or
herdr.dev/mods page to point at. Earful has a pre-release, 0.1.0-rc.1, on the [GitHub release page](https://github.com/dafrick/herdr-voice/releases).
The mic, the key, the palette entries, the popup, and first-run setup (install, model, key, mic placement, practice)
work. Setup installs Earful 0.1.0-rc.1, pinned in `earful.lock.json`; that install is not yet tested on a clean
account. Plan:
[`openspec/changes/add-voice-dictation/`](../../openspec/changes/add-voice-dictation/).

## Install

After the first release, the mod will be listed at herdr.dev/mods. To add it, ask the agent in Herdr: "add the mod at
herdr.dev/mods/dafrick/herdr-voice". It reads `RECIPE.md`, copies the mod's files into `mods/herdr-voice/` in your
Herdr home (the name matters: the mod loads its icons from that path) and runs `herdr-app check` on it. Setup then
binds the key for you; the `keys.json` in the folder is only a suggestion and is not copied. The release zip holds
the mod's files at its top, next to `RECIPE.md`, `preview.png` and `LICENSE`. Whether herdr.dev/mods lists a mod that sits in
`modules/herdr-voice/` of a larger repo is not confirmed yet; that is checked at the first release.

Without a release, copy `modules/herdr-voice/mod/` from this repo to `mods/herdr-voice/` in your Herdr home and run
`herdr-app check` on it.

The mod needs Earful (protocol 1). Setup installs a pinned release of it, or uses an `earful` on PATH when its
protocol fits. Until the mod is released, copying it by hand still installs the pinned Earful in setup; or install Earful
yourself first (see [Earful's README](../earful/README.md#install)).

On NixOS the downloaded Earful cannot find `libasound.so.2`. Use the repo's Nix package instead
(`nix profile install github:dafrick/herdr-voice#earful`) and keep it on PATH; setup accepts an `earful` on PATH
when its version matches.

## First run

Open the palette and run "Dictation: set up, last result and settings". Setup is five steps in order; Enter runs
the active step's main button.

1. **Dictation service.** Uses the `earful` on your PATH when it fits ("Earful ... is ready"). Otherwise it offers
   Install: it downloads the release the mod pins, checks its SHA-256, and puts it in
   `~/.local/share/earful/` without root and without touching PATH. A failed download or checksum installs nothing
   and offers Install again. With no lock file it says "no Earful release is pinned yet; put `earful` on your
   PATH"; with a broken one it says the lock file is broken. If the download cannot start (for example
   `libasound.so.2` is missing), setup names the library and says what to install.
2. **Speech model.** Suggests `base` (about 150 MB), downloads it with a progress bar and selects it. Other
   sizes are in the popup's settings later.
3. **Toggle key.** Binds Ctrl+Space in your `keys.json`, adding one line and never replacing a key you use. If
   Ctrl+Space is taken it offers others.
4. **The mic.** "Add the mic" puts it at the bottom right of your layout. On Herdr's own layout it makes your copy,
   "Herdr + mic", and leaves the original alone. "Skip, use the key" adds no mic; the key still works
   (on Herdr's own layout that makes "Herdr + key").
5. **Try it.** Setup shows a sentence to read aloud and coaches you as it goes. Click Start (or press the key), read
   the sentence, then click Finish (or press the key again). It shows what it heard ("You said: ...", "That's it")
   and types nothing. After 4 seconds of silence it says it can't hear you and lists the microphones to pick
   from. Done ends setup; Skip ends it without a practice.

Earful records from the system's default microphone; pick another in the setup's practice step or later in the
popup. Run setup again any time from the palette.

## The key and the palette

Ctrl+Space (in `keys.json`, section `global`) starts a dictation in the focused terminal and, pressed again,
finishes it. Change the key by editing your own `keys.json`; the mod's commands are `herdr-voice.toggle`,
`herdr-voice.cancel` and `herdr-voice.popup`. The same three are in the palette as "Dictate: start or finish",
"Dictate: cancel" and "Dictation: set up, last result and settings".

The mic is a small button at the bottom right of the terminal area, placed there by setup's "Add the mic" ("Remove
the mic" in the popup takes it out). The key and the palette work without it. It is dimmed when no terminal is
focused.

| You see | It means |
|---|---|
| Mic icon | Ready. Click it, or press the key. |
| × · bars · ■ | Recording. The bars follow your voice. ■ or the key finishes; × discards. |
| Seconds in the warning color before ■ | The last 30 seconds before the recording limit (300 s by default). |
| Spinning ring, "Transcribing" | Turning your speech into text. × is shown when you hover. |
| Check mark | The text is in the terminal. Nothing is sent. |
| "Discarded" | You cancelled. Nothing was typed. |

## What the notes mean

A note is one line on the mic that goes away after about six seconds. The same line is a notification in Herdr when
the mic is off screen. Success and cancel never notify.

| Note | What happened | What to do |
|---|---|---|
| Focus a terminal to dictate | No terminal is focused. | Click a terminal, try again. |
| Didn't hear anything | The recording had no speech. | Speak closer or louder; check the microphone. |
| Copied to clipboard (Insert) | The pane you started in closed, or the paste failed. The text is on the clipboard. | Focus a terminal and click Insert, or paste it yourself. |
| Couldn't copy · text kept (Show) | The text could not be inserted or copied. It is kept in the popup. | Click Show; copy from the popup. |
| Joined into one line | The text had line breaks; they became spaces so no line is sent. | Nothing. |
| Using <microphone> (Change) | The microphone you picked is gone; Earful used another. The text was still inserted. | Click Change to pick another. |
| No microphone found / Couldn't use ... (Choose microphone) | Earful could not open the microphone. | Pick one, or check the system's sound settings. |
| No speech model installed (Set up) | The chosen model is not downloaded. | Click Set up, or `earful models install base --wait`. |
| Couldn't transcribe / Dictation failed (Show) | The engine failed. | Click Show; try again. |
| Couldn't start dictation (Show) | Earful refused to start for a reason the mod has no words for. | Click Show; `earful status` in a terminal. |
| This Earful can't type into herdr | The Earful in use is too old or built without the herdr terminal sink. | Update Earful (run setup again; it offers "Update Earful" when the one in use is too old). |
| Nothing to insert / Couldn't insert | In the popup, Insert again found no kept result, or the paste failed. | Dictate again, or copy the text from the popup. |
| Couldn't start Earful | The service did not start in 10 seconds. | `earful status` in a terminal shows why. |
| Dictation lost · Earful stopped | The service exited during a recording. | Dictate again. |
| Busy · in <pane> / Busy · <app> | A dictation is already running, in that pane or for that app. | Finish it there (or press the key in that pane), then start yours. |

A small dot on the mic: the accent dot means setup is not finished (no Earful or no model), the warning dot means a
result was kept (open the popup), the error dot means the last attempt failed (it clears on the next one). Notes
carry the same three levels as a dot or, for warnings, a warning icon.

## The popup

After setup, the palette entry opens it at the last result; so does a note's Show button, and a right-click on the mic opens it for the microphone. It shows the last result with Copy, Copy
without replacements, Insert again and Clear, and the settings Earful keeps: microphone, model, language,
vocabulary (terms Whisper should know), replacement rules (`from = to`, one per line) and the recording limit.
Changes apply to the next dictation; Save is off while one is active.

## Privacy

Audio is recorded, transcribed on your machine and dropped; it is never stored or sent. The mod talks only to
Earful on `127.0.0.1`. Setup downloads Earful (from this project's GitHub release) and a model (from Hugging Face), once. See
[Earful's privacy notes](../earful/README.md#privacy).

## More

- Fit and design: [`docs/architecture.md`](../../docs/architecture.md); changing the mod: [CONTRIBUTING.md](CONTRIBUTING.md).
- The whole project: the [root README](../../README.md).
