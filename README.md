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

The mod is not released yet, so you install it from a clone of this repo:
`git clone https://github.com/dafrick/herdr-voice`.

1. Install Earful, the dictation service: the release tarball of its pre-release, 0.1.0-rc.1, from the
   [release page](https://github.com/dafrick/herdr-voice/releases), or `nix profile install
   github:dafrick/herdr-voice#earful`, which builds `main`. Details: [Earful's README](modules/earful/README.md#install).
   Until the mod is released, setup can't install Earful for you, so put `earful` on your PATH first.
2. Copy `modules/herdr-voice/mod/` to `mods/herdr-voice/` in your Herdr App home (`~/.config/herdr-app` by
   default). The folder must be called `herdr-voice`.
3. In Herdr App, open the palette and run "Dictation: set up, last result and settings". Setup finds Earful,
   downloads a speech model, binds the key, adds the mic and lets you try it. More in
   [the mod's README](modules/herdr-voice/README.md).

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
