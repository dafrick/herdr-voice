# herdr-voice

Talk to your coding agent instead of typing. herdr-voice adds voice dictation to
[Herdr App](https://github.com/herdrdev/herdr-app), and everything runs on your own machine.

<!-- demo: modules/herdr-voice/docs/demo.gif -->
![Dictating into a terminal with Ctrl+Space](modules/herdr-voice/docs/journeys/dictate-by-key.gif)

## How it works

1. Click in a terminal and press Ctrl+Space (or click the mic).
2. Speak.
3. Press Ctrl+Space again (or click ■).
4. The text appears in that terminal's input line. It is only sent when you press Enter.

Nothing leaves your machine: your speech is turned into text locally with OpenAI's open Whisper models, and the
audio is never stored or sent. The only network use is downloading Earful and a speech model, once, when you ask.

## Install and try

The mod's first pre-release, 0.1.0-rc.1, is not published yet, so install it from a clone of this repo:
`git clone https://github.com/dafrick/herdr-voice`.

1. Copy `modules/herdr-voice/mod/` to `mods/herdr-voice/` in your Herdr App home (`~/.config/herdr-app` by
   default). The folder must be called `herdr-voice`.
2. In Herdr App, open the palette and run "Dictation: set up, last result and settings". Setup installs Earful,
   the dictation service (the pre-release 0.1.0-rc.1 the mod pins), or uses an `earful` on your PATH. Then it
   downloads a speech model, binds the key, adds the mic and lets you try it.

On NixOS the downloaded Earful cannot find `libasound.so.2`: install it with
`nix profile install github:dafrick/herdr-voice#earful` first. More in [the mod's README](modules/herdr-voice/README.md)
and [Earful's README](modules/earful/README.md#install).

## Modules

- **[herdr-voice](modules/herdr-voice/README.md)**: the Herdr App mod: the mic, the key, setup, and a popup with
  the last result and the settings.
- **[Earful](modules/earful/README.md)**: the dictation service, with no UI. It records, transcribes and delivers
  the text. Any app can use it through its local WebSocket protocol or its `earful` command.
- **[clerical](modules/clerical/README.md)**: checks a command-line tool against the clig.dev guidelines and the
  AXI principles. We use it on `earful`; it depends on nothing else here.

## More

- Changing the code: [CONTRIBUTING.md](CONTRIBUTING.md). How the pieces fit:
  [`docs/architecture.md`](docs/architecture.md). Specs and planned changes: [`openspec/`](openspec/).
- Reporting a security problem: [SECURITY.md](SECURITY.md).
