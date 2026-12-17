# herdr-voice

Talk to your coding agent instead of typing. herdr-voice adds voice dictation to
[Herdr App](https://github.com/herdrdev/herdr-app), and everything runs on your own machine.

![herdr-voice: press a key, speak, and the text appears in the agent's prompt, unsent](modules/herdr-voice/docs/demo.gif)

## How it works

1. Click in a terminal and press Ctrl+Space (or click the mic).
2. Speak.
3. Press Ctrl+Space again (or click ■).
4. The text appears in that terminal's input line. It is only sent when you press Enter.

Nothing leaves your machine: your speech is turned into text locally with OpenAI's open Whisper models, and the
audio is never stored or sent. The only network use is downloading Earful and a speech model, once, when you ask.

## Install and try

You need [Herdr App](https://herdr.dev/download) on Linux (x86_64 or aarch64, glibc 2.35 or newer). Then download
the mod from the newest `herdr-voice-v…` release on the [releases page](https://github.com/dafrick/herdr-voice/releases),
unzip it into your Herdr home and run setup from the palette; [the mod's README](modules/herdr-voice/README.md#install)
has the steps, and what to do on NixOS.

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
