# herdr-voice

herdr-voice is a [Herdr App](https://github.com/herdrdev/herdr-app) mod for voice dictation. Click the mic or
press a key, speak, and the text lands in the agent's input box in the pane you started in. It is only submitted
if you ask. The mod uses [Earful](../earful/README.md) to record and transcribe, on your machine.

Status: in development, and not released yet. The mod has no version, zip or herdr.dev/mods page to point at.
Earful has a pre-release, 0.1.0-rc.1, on the [GitHub release page](https://github.com/dafrick/herdr-voice/releases). The mic, the key, the palette entries, the popup, and first-run
setup (install, model, key, mic placement, practice) work. The one step that waits for the mod's release is
the one-click Earful install: the mod has no `earful.lock.json` naming an Earful release to install until then. Plan:
[`openspec/changes/add-voice-dictation/`](../../openspec/changes/add-voice-dictation/).

## Install

After the first release, ask the agent in Herdr: "add the mod at herdr.dev/mods/dafrick/herdr-voice". It follows
`RECIPE.md`: it copies the mod into `mods/herdr-voice/` in your Herdr home and runs `herdr-app check` on it.
Until then, do the same by hand with `modules/herdr-voice/mod/` from this repo. The folder must be called
`herdr-voice`, as the mod loads its icons from that path.

The mod needs Earful (protocol 1). Setup installs a pinned release of it, or uses an `earful` on PATH when its
protocol fits. Until the mod is released, install Earful yourself first (the pre-release tarball works; see
[Earful's README](../earful/README.md#install)).

## First run

Open the palette and run "Dictation: set up, last result and settings". Setup has five steps; Enter runs the
active step's main button, and you can run setup again any time.

1. **Dictation service.** Uses the `earful` on your PATH when it fits. Otherwise it offers to install the release
   the mod pins, checked against its SHA-256, into `~/.local/share/earful/`, without root and without touching PATH.
2. **Speech model.** Suggests `base` (about 150 MB) and downloads it. Other sizes are in the popup's settings.
3. **Toggle key.** Binds Ctrl+Space in your `keys.json`, or offers another key if that one is taken. It never
   replaces a key you use.
4. **The mic.** "Add the mic" puts it at the bottom right of your layout; on Herdr's own layout it makes a copy,
   "Herdr + mic", and leaves the original alone. "Skip, use the key" adds no mic.
5. **Try it.** Read the sentence it shows between Start and Finish (or the key). It shows what it heard and types
   nothing. If it hears nothing, it lists the microphones to pick from.

## The key and the palette

Ctrl+Space starts a dictation in the focused terminal and, pressed again, finishes it. To change the key, edit
your own `keys.json` (section `global`); the mod's commands are `herdr-voice.toggle`, `herdr-voice.cancel` and
`herdr-voice.popup`, also in the palette as "Dictate: start or finish", "Dictate: cancel" and "Dictation: set up,
last result and settings".

The mic sits at the bottom right of the terminal area ("Remove the mic" in the popup takes it out). The key and the
palette work without it. It is dimmed when no terminal is focused.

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

The palette entry and a note's Show button open it at the last result; a right-click on the mic opens it at the
microphone. It has the last result (Copy, Copy without replacements, Insert again, Clear) and Earful's settings:
microphone, model, language, vocabulary (terms Whisper should know), replacement rules (`from = to`, one per line)
and the recording limit. Changes apply to the next dictation.

## Privacy

Audio is recorded, transcribed on your machine and dropped; it is never stored or sent. The mod talks only to
Earful on `127.0.0.1`. Setup downloads Earful (from this project's GitHub release) and a model (from Hugging Face), once. See
[Earful's privacy notes](../earful/README.md#privacy).

## More

- Fit and design: [`docs/architecture.md`](../../docs/architecture.md); changing the mod: [CONTRIBUTING.md](CONTRIBUTING.md).
- The whole project: the [root README](../../README.md).
