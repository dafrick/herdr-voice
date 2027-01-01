<h1 align="center">herdr-voice</h1>

<p align="center">
  <a href="https://github.com/dafrick/herdr-voice/releases/latest"><img src="https://img.shields.io/github/v/release/dafrick/herdr-voice?display_name=release&label=release" alt="latest release" /></a>
  <a href="https://github.com/dafrick/herdr-voice/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/dafrick/herdr-voice/ci.yml?branch=main&label=CI" alt="CI status on main" /></a>
  <img src="https://img.shields.io/badge/platform-Linux-informational" alt="platform: Linux" />
  <a href="LICENSE"><img src="https://img.shields.io/github/license/dafrick/herdr-voice" alt="license: Apache-2.0" /></a>
  <a href="https://herdr.dev/mods/dafrick/herdr-voice"><img src="https://img.shields.io/badge/herdr-mod-orange" alt="herdr mod" /></a>
</p>

<p align="center">
  <a href="#install">Install</a> · <a href="https://herdr.dev/mods/dafrick/herdr-voice">Gallery</a> · <a href="modules/herdr-voice/README.md">How to use</a> · <a href="#docs">Docs</a>
</p>

---

# Talk to your coding agent instead of typing.

**herdr-voice is security-minded local dictation for Herdr on Linux: a [Herdr App](https://github.com/herdrdev/herdr-app)
mod that adds voice dictation, and everything runs on your own machine.**

![herdr-voice: press a key, speak, and the text appears in the agent's prompt, unsent](modules/herdr-voice/docs/demo.gif)

## Install

Paste this into your coding agent in Herdr:

```text
Install the herdr-voice mod from https://herdr.dev/mods/dafrick/herdr-voice
```

Or run the installer yourself:

```sh
curl -fsSL https://github.com/dafrick/herdr-voice/releases/latest/download/install.sh | sh
```

It installs the latest release into `~/.config/herdr-app/mods/herdr-voice` (or the Herdr home `HERDR_APP_HOME`
names), and only after the download matches the release's checksum. To read it before you run it:

```sh
curl -fsSLO https://github.com/dafrick/herdr-voice/releases/latest/download/install.sh
gh attestation verify install.sh -R dafrick/herdr-voice   # optional: built by this repo's release (gh 2.49+)
less install.sh
sh install.sh
```

Then restart Herdr, open the palette and run "Voice: setup", which installs Earful and a speech model for you.

You need Linux (x86_64 or aarch64) with glibc 2.35 or newer and ALSA's `libasound.so.2` (from alsa-lib: the
`libasound2` package on Ubuntu), and [Herdr App](https://herdr.dev/download) 0.1.21 or newer, with `herdr-app` on
your PATH.

<details>
<summary>Install by hand</summary>

Download `herdr-voice-<version>.zip` from the
[latest herdr-voice release](https://github.com/dafrick/herdr-voice/releases/latest) and unzip it into your Herdr home
(`~/.config/herdr-app`, or the folder `HERDR_APP_HOME` names). The folder must be called `herdr-voice`:

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-<version>.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice   # checks that herdr-app can load the mod
```

Then run "Voice: setup" from Herdr's palette.

</details>

<details>
<summary>NixOS</summary>

The Earful that setup downloads cannot find `libasound.so.2` there, so install Earful with Nix first and keep it on
PATH; setup then uses it. Use the Earful version that release's notes name. It builds from source, which takes a few
minutes, and runs on the CPU only:

```sh
nix profile install github:dafrick/herdr-voice/earful-v<version>#earful
```

Releases published from now on, after Earful 0.1.1 and herdr-voice 0.1.5, are immutable: their files and their tag
cannot change. Those releases and older ones are not, and their tags could be moved, so to pin exactly the code a
release was built from, use its commit (the full SHA its tag points to):

```sh
nix profile install github:dafrick/herdr-voice/<full commit sha>#earful
```

`nix profile install github:dafrick/herdr-voice#herdr-app` installs the herdr-app version `main` is tested with. Then
install the mod as above.

</details>

Earful uses your GPU (Vulkan) when it finds one. If dictation is slow, set "Run on" to CPU in "Voice: settings".

## How it works

1. Click in a terminal and press Ctrl+Space (or click the mic).
2. Speak.
3. Press Ctrl+Space again (or click ■).
4. The text appears in that terminal's input line. It is only sent when you press Enter.

Nothing leaves your machine: your speech is turned into text locally with OpenAI's open Whisper models, and the
audio is never stored or sent. The only network use is downloading Earful and a speech model, once, when you ask.
More on the key, the mic and the settings: [the mod's README](modules/herdr-voice/README.md).

## What's new

- "Voice: uninstall" removes the mod and what setup added; "Voice: setup" runs setup again (herdr-voice 0.1.5).
- `large-v3-turbo`, the most accurate model (Earful 0.1.1).
- "Run on" in the settings: Automatic, CPU or GPU.

Everything else: the change logs of [herdr-voice](modules/herdr-voice/CHANGELOG.md) and
[Earful](modules/earful/CHANGELOG.md).

## Something wrong?

The mic's notes and the popup ("Voice: settings") say what failed, and most notes carry a button that fixes it. When
that is not enough, see [what to do for each note](modules/herdr-voice/README.md#when-a-notes-button-is-not-enough),
or run `earful status`. Still stuck? [Open an issue](https://github.com/dafrick/herdr-voice/issues/new).

## Uninstall

Run "Voice: uninstall" from Herdr's palette. It asks whether to delete Earful and its speech models too, removes
what setup added and then the mod, and says what it removed. An `earful` you installed yourself stays.

<details>
<summary>Uninstall by hand</summary>

With Herdr App closed:

1. Delete `~/.config/herdr-app/mods/herdr-voice/`, and the `herdr-voice.*` lines in `~/.config/herdr-app/keys.json`.
2. In `~/.config/herdr-app/layouts/`, delete the copies setup made of Herdr's layouts (`main-herdr-voice.json` and
   the other `*-herdr-voice.json`; older versions made `main-mic.json`, `terminals-key.json` and the other `*-mic.json`
   and `*-key.json`), and the `herdr-voice-mic` float in your own layouts. In `~/.config/herdr-app/settings.json`,
   delete each deleted copy's entry under `layouts` (`"main-herdr-voice": {…}`, `"main-mic": {…}`).
3. Stop Earful: `~/.local/share/earful/bin/current/earful service stop` if setup installed it, else `earful service
   stop`. Then delete `~/.local/share/earful/` (Earful and its models) and `~/.config/earful/`. If you installed
   Earful with Nix, also run `nix profile remove earful`.

</details>

## Modules

- **[herdr-voice](modules/herdr-voice/README.md)**: the Herdr App mod: the mic, the key, setup, and a popup with
  the last result and the settings.
- **[Earful](modules/earful/README.md)**: the dictation service, with no UI. It records, transcribes and delivers
  the text. Any app can use it through its local WebSocket protocol or its `earful` command.

## Docs

- Changing the code: [CONTRIBUTING.md](CONTRIBUTING.md). How the pieces fit:
  [`docs/architecture.md`](docs/architecture.md). Specs and planned changes: [`openspec/`](openspec/).
- Reporting a security problem: [SECURITY.md](SECURITY.md).
- [clerical](https://github.com/dafrick/clerical) checks the `earful` command against the clig.dev guidelines and the
  AXI principles. It began here and is now a project of its own.
