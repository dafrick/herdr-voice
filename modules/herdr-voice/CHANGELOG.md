# Change log

One `## <version>` section per release, written in the pull request that sets `version` in `mod/mod.json`. The
release notes are that section; a release without it is refused (CONTRIBUTING, "Releases").

## 0.1.0-rc.1

First pre-release of herdr-voice.

### What it does

herdr-voice adds voice dictation to herdr-app. Click the mic or press a key, speak, and the text lands in the agent's
input box in the pane you started in. It is only sent if you ask. Speech is turned into text on your machine.

### What this pre-release contains

- The mic, the key (Ctrl+Space), the palette entries and the popup.
- First-run setup: it installs the dictation service, downloads a speech model, binds the key, adds the mic and lets
  you practise.
- It is a release candidate. Expect rough edges.

### What you need

- herdr-app 0.1.21 (the version this release was tested with).
- Setup installs Earful 0.1.0-rc.1 for you, the local dictation service. It checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that.
- Linux only (x86_64 and aarch64). macOS and Windows are not supported yet.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-0.1.0-rc.1.zip -R dafrick/herdr-voice
```
