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

## Install

You need Linux (x86_64 or aarch64) with glibc 2.35 or newer and ALSA's `libasound.so.2` (from alsa-lib: the
`libasound2` package on Ubuntu), and [Herdr App](https://herdr.dev/download) 0.1.21 or newer.

**Ubuntu and other distros.** Download `herdr-voice-<version>.zip` from the
[latest herdr-voice release](https://github.com/dafrick/herdr-voice/releases/latest) and unzip it into your Herdr home
(`~/.config/herdr-app`, or the folder `HERDR_APP_HOME` names). The folder must be called `herdr-voice`:

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-<version>.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice   # checks that herdr-app can load the mod
```

Then open Herdr's palette and run "Voice: setup", which installs Earful and a speech model for you.

**NixOS.** The Earful that setup downloads cannot find `libasound.so.2` there, so install Earful with Nix first and
keep it on PATH; setup then uses it. Use the Earful version that release's notes name. It builds from source, which
takes a few minutes, and runs on the CPU only:

```sh
nix profile install github:dafrick/herdr-voice/earful-v<version>#earful
```

`nix profile install github:dafrick/herdr-voice#herdr-app` installs the herdr-app version `main` is tested with. Then
install the mod as above.

Earful uses your GPU (Vulkan) when it finds one. If dictation is slow, set "Run on" to CPU in "Voice: settings".
How to use the mod: [its README](modules/herdr-voice/README.md).

## Uninstall

Run "Voice: uninstall" from Herdr's palette. It asks whether to delete Earful and its speech models too, removes
what setup added and then the mod, and says what it removed. An `earful` you installed yourself stays.

By hand, with Herdr App closed:

1. Delete `~/.config/herdr-app/mods/herdr-voice/`, and the `herdr-voice.*` lines in `~/.config/herdr-app/keys.json`.
2. In `~/.config/herdr-app/layouts/`, delete the copies setup made of Herdr's layouts (`main-herdr-voice.json` and
   the other `*-herdr-voice.json`; older versions made `main-mic.json`, `terminals-key.json` and the other `*-mic.json`
   and `*-key.json`), and the `herdr-voice-mic` float in your own layouts. In `~/.config/herdr-app/settings.json`,
   delete each deleted copy's entry under `layouts` (`"main-herdr-voice": {…}`, `"main-mic": {…}`).
3. Stop Earful: `~/.local/share/earful/bin/current/earful service stop` if setup installed it, else `earful service
   stop`. Then delete `~/.local/share/earful/` (Earful and its models) and `~/.config/earful/`. If you installed
   Earful with Nix, also run `nix profile remove earful`.

## Modules

- **[herdr-voice](modules/herdr-voice/README.md)**: the Herdr App mod: the mic, the key, setup, and a popup with
  the last result and the settings.
- **[Earful](modules/earful/README.md)**: the dictation service, with no UI. It records, transcribes and delivers
  the text. Any app can use it through its local WebSocket protocol or its `earful` command.

## More

- Changing the code: [CONTRIBUTING.md](CONTRIBUTING.md). How the pieces fit:
  [`docs/architecture.md`](docs/architecture.md). Specs and planned changes: [`openspec/`](openspec/).
- Reporting a security problem: [SECURITY.md](SECURITY.md).
- [clerical](modules/clerical/README.md) checks a command-line tool against the clig.dev guidelines and the AXI
  principles. We use it on `earful`; it depends on nothing else here.
