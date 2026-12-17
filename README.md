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

You need [Herdr App](https://herdr.dev/download) on Linux (x86_64 or aarch64, glibc 2.35 or newer). Each release's
notes say which herdr-app version it was tested with. On NixOS, or to get exactly the version this repo tests with:
`nix profile add github:dafrick/herdr-voice#herdr-app`.

1. From the newest `herdr-voice-v…` release on the [releases page](https://github.com/dafrick/herdr-voice/releases),
   download `herdr-voice-<version>.zip` and unzip it into `mods/herdr-voice/` in your Herdr App home
   (`~/.config/herdr-app` by default): `unzip herdr-voice-<version>.zip -d ~/.config/herdr-app/mods/herdr-voice`.
   The zip has no top folder, and the folder must be called `herdr-voice`.
2. `herdr-app check ~/.config/herdr-app/mods/herdr-voice` checks that herdr-app can load the mod.
3. In Herdr App, open the palette and run "Dictation: set up, last result and settings". Setup installs Earful,
   the dictation service the mod pins, or uses an `earful` on your PATH. Then it downloads a speech model, binds
   the key, adds the mic and lets you try it.

On NixOS, Earful's release tarball cannot run (it needs `libasound.so.2`): install Earful with Nix first, as
[Earful's README](modules/earful/README.md#install) says. More in [the mod's README](modules/herdr-voice/README.md).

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
