# Change log

One `## <version>` section per release, written in the pull request that sets `version` in `mod/mod.json`. The
release notes are that section; a release without it is refused (CONTRIBUTING, "Releases").

## Unreleased

### Changes since 0.1.0-rc.1

- The popup's microphone setting is a list of the microphones with live levels ("Listen again"); picking one saves
  it. Right-click on the mic, "Choose microphone" and "Change" open it.
- The mod works with Earful protocol 1.0 and 1.1.
- "Voice: start or finish" in the palette opens setup before setup instead of an error, and the settings entry is
  now "Voice: settings".
- "Add the mic" works again after the mic was removed on rc.1 (it switches to your "Herdr + mic" copy).
- "Insert again" after the pane closed inserts into the focused terminal.
- A microphone lost before you spoke says "Lost the microphone", not "Didn't hear anything".
- The popup's "Couldn't reach Earful" has Retry, and the popup connects again by itself when Earful drops it.
- When setup can't start Earful, it says why ("Couldn't start Earful: The service did not start within 10
  seconds"), not "Couldn't start Earful" twice.
- On NixOS, setup gives the Nix install line when the downloaded Earful can't find `libasound.so.2`.

### What you need

- herdr-app <tested version> (the version this release was tested with), from https://herdr.dev/download.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer, with ALSA (`libasound.so.2`).

### Install

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: start or finish", which opens setup the first time. Another Herdr home,
NixOS and the details: [Install](https://github.com/dafrick/herdr-voice/blob/main/modules/herdr-voice/README.md#install)
in the mod's README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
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
