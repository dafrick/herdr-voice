# herdr-voice

Talk to your coding agent instead of typing. herdr-voice adds voice dictation to
[Herdr App](https://github.com/herdrdev/herdr-app), and everything runs on your own machine.

<!-- demo: modules/herdr-voice/docs/demo.gif -->

## How it works

1. Press Ctrl+Space (or click the mic) in a terminal.
2. Speak.
3. Press the key again. The text lands in that terminal's input line. It is only submitted if you ask.
4. Nothing leaves your machine: speech is turned into text locally with OpenAI's open Whisper models, and the audio
   is never stored or sent.

![herdr-voice: press a key, speak, and the text appears in the agent's prompt, unsent](modules/herdr-voice/docs/demo.gif)

Status: Earful has a pre-release, 0.1.0-rc.1, on the [GitHub release page](https://github.com/dafrick/herdr-voice/releases).
The herdr-voice mod is not released yet.

## Install and try

1. Install Earful, the dictation service: the release tarball (pre-release 0.1.0-rc.1, on the GitHub release
   page), or `nix profile install github:dafrick/herdr-voice#earful`, which builds `main`. Details:
   [Earful's README](modules/earful/README.md#install). Until the mod's own release lists an Earful to install,
   setup needs this `earful` on PATH.
2. Copy `modules/herdr-voice/mod/` to `mods/herdr-voice/` in your Herdr home. After the first release, you can
   ask your agent to add it from herdr.dev/mods instead.
3. In Herdr, open the palette and run "Dictation: set up, last result and settings". Setup finds Earful, downloads
   a speech model, binds the key, adds the mic and lets you try it. More in [the mod's README](modules/herdr-voice/README.md).

The only network use is downloading Earful and a speech model, once, when you ask.

## Modules

- **[herdr-voice](modules/herdr-voice/README.md)**: the Herdr App mod: the mic, the key, setup, and a popup with
  the last result and the settings.
- **[Earful](modules/earful/README.md)**: the dictation service, with no UI. It records, transcribes and delivers
  the text. Any app can use it through its local WebSocket protocol or its `earful` command.
- **[clerical](modules/clerical/README.md)**: a checker for command-line tools, built on clig.dev and AXI. We use
  it on `earful`; it depends on nothing else here.

## More

- Changing the code: [CONTRIBUTING.md](CONTRIBUTING.md). How the pieces fit:
  [`docs/architecture.md`](docs/architecture.md). Specs and planned changes: [`openspec/`](openspec/).
- Reporting a security problem: [SECURITY.md](SECURITY.md).
