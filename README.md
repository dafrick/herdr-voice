# herdr-voice

Local voice dictation for [Herdr App](https://github.com/herdrdev/herdr-app): click the mic or press a key, speak,
and the text lands in the agent's input box in the pane you started in. It is only submitted if you ask. Speech is
transcribed on your machine with OpenAI's open Whisper models.

Status: planning. Specs and changes live in [`openspec/`](openspec/); the architecture is in
[`docs/architecture.md`](docs/architecture.md).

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
