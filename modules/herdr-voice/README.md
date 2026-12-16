# herdr-voice

herdr-voice is a [Herdr App](https://github.com/herdrdev/herdr-app) mod for voice dictation. Click the mic or
press a key, speak, and the text lands in the agent's input box in the pane you started in. It is only submitted
if you ask. The mod uses [Earful](../earful/README.md) to record and transcribe, on your machine.

Status: in development; the plan is in
[`openspec/changes/add-voice-dictation/`](../../openspec/changes/add-voice-dictation/). The mic, the key, the
palette entries, the popup and setup work; the one-click Earful install waits for the first Earful release.

## What it does

- An inline mic at the bottom right of the terminal area. Click it or press Ctrl+Space in a terminal to start;
  it grows into × / level meter / ■ while you dictate. Press the key again or click ■ to finish, × to discard.
- The text goes into the terminal you started in, without Enter. When it cannot (the pane closed), it goes to
  the clipboard and the mic says so ("Copied to clipboard", with Insert to put it into the focused terminal).
- Palette entries: "Dictate: start or finish", "Dictate: cancel", "Dictation: last result and settings".
- A popup with the last result (copy, copy without replacements, insert again, clear) and the settings:
  microphone, model, language, vocabulary, replacement rules and recording limit.

## Setup

Open the palette and run "Dictation: set up, last result and settings". Setup finds or installs Earful (a pinned,
verified release, or the `earful` on your PATH), downloads a speech model, binds Ctrl+Space (or another key if that
one is taken), adds the mic to your layout (on Herdr's own layout it makes your copy, "Herdr + mic"; "Skip, use the
key" adds none), and lets you try it once. Enter runs each step's main button.

## More

- How the mod and Earful fit: [`docs/architecture.md`](../../docs/architecture.md).
- The whole project: the [root README](../../README.md).
