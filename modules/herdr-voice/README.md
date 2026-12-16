# herdr-voice

herdr-voice is a [Herdr App](https://github.com/herdrdev/herdr-app) mod for voice dictation. Click the mic or
press a key, speak, and the text lands in the agent's input box in the pane you started in. It is only submitted
if you ask. The mod uses [Earful](../earful/README.md) to record and transcribe, on your machine.

Status: in development; the plan is in
[`openspec/changes/add-voice-dictation/`](../../openspec/changes/add-voice-dictation/). The mic, the key, the
palette entries and the popup work with an `earful` on PATH; one-click setup and placing the mic come next.

## What it does

- An inline mic at the bottom right of the terminal area. Click it or press Ctrl+Space in a terminal to start;
  it grows into × / level meter / ■ while you dictate. Press the key again or click ■ to finish, × to discard.
- The text goes into the terminal you started in, without Enter. When it cannot (the pane closed), it goes to
  the clipboard and the mic says so ("Copied to clipboard", with Insert to put it into the focused terminal).
- Palette entries: "Dictate: start or finish", "Dictate: cancel", "Dictation: last result and settings".
- A popup with the last result (copy, copy without replacements, insert again, clear) and the settings:
  microphone, model, language, vocabulary, replacement rules and recording limit.

## What it will do

- One-click setup that installs a pinned, verified Earful, a model and the mic (task 7.6, 7.7).

## More

- How the mod and Earful fit: [`docs/architecture.md`](../../docs/architecture.md).
- The whole project: the [root README](../../README.md).
