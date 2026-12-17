# Change log

One `## <version>` section per release, written in the pull request that sets `version` in `mod/mod.json`. The
release notes are that section; a release without it is refused (CONTRIBUTING, "Releases").

## Unreleased

Rename this heading to the version when it is released, and fill in the herdr-app version it was tested with; the
sections below carry over into its notes.

### What you need

- herdr-app <tested version> (the version this release was tested with), from https://herdr.dev/download.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer, with ALSA (`libasound.so.2`).

### Install

1. Unzip the zip into `mods/herdr-voice/` in your Herdr home (`~/.config/herdr-app`, or the folder
   `HERDR_APP_HOME` names). The zip has no top folder, so unzip it into that folder, not into `mods/`:
   `unzip herdr-voice-<version>.zip -d ~/.config/herdr-app/mods/herdr-voice`.
2. Run `herdr-app check ~/.config/herdr-app/mods/herdr-voice` (use your Herdr home).
3. Open the palette and run "Dictation: set up, last result and settings".

On NixOS the Earful that setup downloads cannot run, as it cannot find `libasound.so.2`. Install Earful with Nix
first (`nix profile add github:dafrick/herdr-voice/earful-v<earful version>#earful`; it builds from source in a few
minutes); setup uses an `earful` on PATH when its version matches.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-<version>.zip -R dafrick/herdr-voice && echo verified
```

## 0.1.0-rc.1

First pre-release of herdr-voice. It is a release candidate: expect rough edges.

### What it does

herdr-voice adds voice dictation to herdr-app. Click the mic or press a key, speak, and the text lands in the agent's
input box in the pane you started in. It is not sent; you press Enter yourself. Speech is turned into text on your machine.

### What this pre-release contains

- The mic, the key (Ctrl+Space), the palette entries and the popup.
- First-run setup: it installs the dictation service, downloads a speech model, binds the key, adds the mic and lets
  you practise.

### What you need

- herdr-app 0.1.21 (the version this release was tested with).
- Setup installs Earful 0.1.0-rc.1 for you, the local dictation service. It checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (for example Ubuntu 22.04 or later), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

1. Unzip it into `mods/herdr-voice/` in your Herdr home (`~/.config/herdr-app`, or the folder `HERDR_APP_HOME`
   points to). The folder name must be exactly `herdr-voice`: the mod finds its icons and its `earful.lock.json`
   there.
2. Run `herdr-app check ~/.config/herdr-app/mods/herdr-voice` (use your Herdr home).
3. Open the palette and run "Dictation: set up, last result and settings".

`RECIPE.md`, `preview.png` and `LICENSE` can stay in the folder or be left out. `keys.json` is only a suggestion:
setup binds the key for you.

On NixOS the downloaded Earful cannot find `libasound.so.2`. Install the repo's Nix package instead
(`nix profile install github:dafrick/herdr-voice#earful`); setup uses an `earful` on PATH when its version matches.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-0.1.0-rc.1.zip -R dafrick/herdr-voice
```
