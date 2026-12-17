# herdr-voice

Local voice dictation for [Herdr App](https://github.com/herdrdev/herdr-app): click the mic or press a key, speak,
and the text lands in the agent's input box in the pane you started in. It is only submitted if you ask. Speech is
transcribed on your machine with OpenAI's open Whisper models.

![herdr-voice: press a key, speak, and the text appears in the agent's prompt, unsent](modules/herdr-voice/docs/demo.gif)

Status: Earful has a pre-release, 0.1.0-rc.1, on the [GitHub release page](https://github.com/dafrick/herdr-voice/releases).
The herdr-voice mod's first pre-release, 0.1.0-rc.1, is being prepared and is not published yet. Specs and changes live
in [`openspec/`](openspec/); the architecture is in [`docs/architecture.md`](docs/architecture.md).

## Modules

- **Earful** (`modules/earful/`): a local dictation service with no UI. It records, transcribes and delivers text to a
  sink the client picks. Any app can use it through its local WebSocket protocol or its CLI. It will move to its
  own repo once a second UI exists.
- **herdr-voice** (`modules/herdr-voice/mod/`): the herdr-app mod. An inline mic that grows into
  × / level meter / ■ while you dictate, a popup, and one-click setup that installs Earful, a model and the mic.
- **clerical** (`modules/clerical/`): a general checker for command-line tools, built on clig.dev and AXI. We use
  it to check the `earful` CLI; it does not depend on anything else here.

The mod is shared through herdr.dev/mods (a public repo with the mod folder, `RECIPE.md`, `preview.png` and the
`herdr-mod` topic). Earful also installs on its own (release tarball or Nix).

## Install

- **Earful on its own:** from the release tarball (pre-release 0.1.0-rc.1, on the GitHub release page), or
  `nix profile install github:dafrick/herdr-voice#earful`, which builds `main`. Steps, models and the CLI are
  in [Earful's README](modules/earful/README.md#install).
- **The mod:** copy `modules/herdr-voice/mod/` to `mods/herdr-voice/` in your Herdr home, or, after the first
  release, ask your agent to add it from herdr.dev/mods. Then run "Dictation: set up, last result and settings" from
  the palette: setup finds or installs Earful, picks a model, binds the key and adds the mic. Setup installs
  the Earful release pinned in `earful.lock.json` (0.1.0-rc.1), or uses an `earful` on PATH when it fits. Details
  are in [the mod's README](modules/herdr-voice/README.md).

## Privacy

Audio is transcribed on your machine and never stored or sent. The only network use is downloading Earful and a
Whisper model once, when you ask (Earful honours proxy settings; see its README).
