# herdr-voice

herdr-voice is a [Herdr App](https://github.com/herdrdev/herdr-app) mod for voice dictation. Click the mic or
press a key, speak, and the text lands in the agent's input box in the pane you started in. It is not sent; you
press Enter yourself. The mod uses [Earful](../earful/README.md) to record and transcribe, on your machine.

![herdr-voice: press a key, speak, and the text appears in the agent's prompt, unsent](docs/demo.gif)

## Install

You need [Herdr App](https://herdr.dev/download) on Linux. Each release's notes, on the
[releases page](https://github.com/dafrick/herdr-voice/releases) (tags `herdr-voice-v<version>`), name the herdr-app
version that release was tested with, and say how to verify the download. On NixOS,
`nix profile add github:dafrick/herdr-voice#herdr-app` installs the herdr-app version `main` is tested with
(`nix profile install` on older Nix).

1. Download `herdr-voice-<version>.zip` from the newest release and unzip it into `mods/herdr-voice/` in your Herdr
   home (`~/.config/herdr-app`, or the folder `HERDR_APP_HOME` names). The zip has no top folder:

   ```sh
   mkdir -p ~/.config/herdr-app/mods
   unzip herdr-voice-<version>.zip -d ~/.config/herdr-app/mods/herdr-voice
   ```

   The folder must be called `herdr-voice`, as the mod loads its icons and `earful.lock.json` from that path.
2. `herdr-app check ~/.config/herdr-app/mods/herdr-voice` checks that herdr-app can load the mod.
3. Open the palette and run "Voice: start or finish": the first time, it opens setup ([First run](#first-run)).

The mod needs Earful (protocol 1). Setup installs the release the mod pins, or uses an `earful` on PATH when its
version fits, so you need not install it yourself. On NixOS the downloaded Earful cannot run (it needs
`libasound.so.2`): install it with Nix first, as [Earful's README](../earful/README.md#install) says, and keep it on
PATH.

## First run

Open the palette and run "Voice: start or finish". Until setup has ended it opens setup. Setup has five steps;
Enter runs the active step's main button, Done closes it at the end. After that, "Voice: settings" opens the
settings; "Run setup again" at their top brings setup back.

1. **Dictation service.** Uses the `earful` on your PATH when it fits. Otherwise it offers to install the release
   the mod pins, checked against its SHA-256, into `~/.local/share/earful/`, without root and without touching PATH.
   If the download cannot start (for example `libasound.so.2` is missing), it names the library and what to
   install.
2. **Speech model.** Suggests `base` (about 150 MB) and downloads it. Other sizes are in the popup's settings.
3. **Toggle key.** Pick the key from the free ones (Ctrl+Space is suggested); it goes into your `keys.json`. It
   never replaces a key you use.
4. **The mic.** "Add the mic" puts it at the bottom right of your layout; on Herdr's own layout it makes a copy,
   "Herdr + mic", and leaves the original alone. "Skip, use the key" adds no mic.
5. **Try it.** Setup steps aside into a small window above the mic. Press your key or click the mic, read the
   sentence, and finish with the key or ■, as you will later. Setup shows what it heard and types nothing. If it hears
   nothing, it lists the microphones to pick from.

## The key and the palette

Ctrl+Space starts a dictation in the focused terminal and, pressed again, finishes it. To change the key, use
"Toggle key" in the popup's settings, or edit your own `keys.json` (section `global`); the mod's commands are `herdr-voice.toggle`, `herdr-voice.cancel` and
`herdr-voice.popup`, also in the palette as "Voice: start or finish", "Voice: cancel" and "Voice: settings".
"Voice: press the message's button" runs the button of the message the mic shows, so every one works by key.

The mic sits at the bottom right of the terminal area ("Remove the mic" in the popup takes it out, "Add the mic"
brings it back). It is dimmed when no terminal is focused. The mic is optional: without it, the key still dictates,
and the dictation's progress and messages show in the same spot, which is empty at rest. When you switch to a
layout that has no mic, herdr-voice gives it that spot and says once "This layout has no mic", with "Add the mic"
and "Not here" (also "Voice: no mic spot in this layout" in the palette), which takes the spot out of that layout
for good, until you add the mic there.

What it writes, and how to undo it:
- **Your own layouts:** one invisible float (`herdr-voice-mic`) in `layouts/<name>.json` in herdr's folder. "Not
  here" takes it out and keeps it out until you choose "Add the mic" in that layout.
- **Herdr's "Terminals" and "Herdr 98"** take no changes, so herdr shows a copy of them instead, with the spot:
  "Terminals + key" (`layouts/terminals-key.json`). It is written once and then left as you make it. To remove it,
  choose "Not here" there, then delete the file.
- **Herdr's own "Herdr"** gets no spot: herdr's "next layout" starts from it, and a copy would make it skip
  layouts. There the key still dictates, and herdr's notifications show its progress instead: no level
  meter or countdown, and they appear where herdr puts notifications. Use "Add the mic" ("Herdr + mic") for the
  mic and its spot. To stop this, run "Voice: no mic spot in this layout" from the palette there; "Add the mic"
  undoes it.
A layout herdr starts on that never had a copy of the mod has no spot yet; there "Voice: start or finish" offers
"Add the mic".

| You see | It means |
|---|---|
| Mic icon | Ready. Click it, or press the key. |
| × · bars · ■ | Recording. The bars follow your voice. ■ or the key finishes; × discards. |
| Seconds in the warning color before ■ | The last 30 seconds before the recording limit (300 s by default). |
| Spinning ring, "Transcribing" | Turning your speech into text. × is shown when you hover. |
| Check mark | The text is in the terminal. Nothing is sent. |
| "Discarded" | You cancelled. Nothing was typed. |

## What the notes mean

A note is one line on the mic that goes away after about six seconds. With the mic removed, the control still
appears in its place while you dictate and for the note, then goes away. Success and cancel never notify.

| Note | What happened | What to do |
|---|---|---|
| Focus a terminal to dictate | No terminal is focused. | Click a terminal, try again. |
| Didn't hear anything | The recording had no speech. | Speak closer or louder; check the microphone. |
| Lost the microphone (Choose microphone) | The microphone went away before you said anything. | Plug it in again, or pick another. |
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
| Focus a terminal, then Insert again | In the popup, the result's pane has closed and no terminal is focused. | Click a terminal, then Insert again. |
| Couldn't reach Earful (Retry) | In the popup, Earful did not answer in time, or its connection dropped and connecting again failed. | Click Retry; `earful status` in a terminal shows why. |
| Couldn't start Earful | The service did not start in 10 seconds. | `earful status` in a terminal shows why. |
| Dictation lost · Earful stopped | The service exited during a recording. | Dictate again. |
| Busy · in <pane> / Busy · <app> | A dictation is already running, in that pane or for that app. | Finish it there (or press the key in that pane), then start yours. |

A small dot on the mic: the accent dot means setup is not finished (no Earful or no model), the warning dot means a
result was kept (open the popup), the error dot means the last attempt failed (it clears on the next one). Notes
carry the same three levels as a dot or, for warnings, a warning icon.

## The popup

"Voice: settings" and a note's Show button open it at the last result; a right-click on the mic opens it at the
microphone. It has the last result (Copy, Copy without replacements, Insert again, Clear) and Earful's settings:
microphone, model, language, vocabulary (terms Whisper should know), replacement rules (`from = to`, one per line)
the recording limit, and when copied text is cleared from the clipboard (after 5 minutes unless you change it, if
nothing else was copied since; "Keep" never clears it), and what Earful runs on ("Run on": pick CPU if dictation is
slow on the GPU). Changes apply to the next dictation, "Run on" once Save has restarted Earful; closing the popup
with unsaved changes asks first.

## Privacy

Audio is recorded, transcribed on your machine and dropped; it is never stored or sent. The mod talks only to
Earful on `127.0.0.1`. Setup downloads Earful (from this project's GitHub release) and a model (from Hugging Face), once. See
[Earful's privacy notes](../earful/README.md#privacy).

## More

- Fit and design: [`docs/architecture.md`](../../docs/architecture.md); changing the mod: [CONTRIBUTING.md](CONTRIBUTING.md).
- [`RECIPE.md`](RECIPE.md) describes the mod for the herdr.dev gallery: what it looks like, what it does and what it
  needs. You don't need it to install the mod.
- The whole project: the [root README](../../README.md).
