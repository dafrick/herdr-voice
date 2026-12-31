# Change log

One `## <version>` section per release, written in the pull request that sets `version` in `mod/mod.json`. The
release notes are that section; a release without it is refused (CONTRIBUTING, "Releases").

## 0.1.8

A release of herdr-voice that installs Earful 0.2.0, so a speech engine crash costs only one dictation, and that
says what went wrong when a dictation fails.

### Changes since 0.1.7

- Setup installs Earful 0.2.0. Dictation keeps working after the speech engine crashes or hangs: you lose only that
  one dictation, and the next one starts fresh. Your recordings and files are better protected, as the speech
  engine runs locked down, and Earful keeps a small log of why something failed, without anything you said.
- Show after a failed dictation says what went wrong: the popup opens with a "What went wrong" section that names
  the failure and what you can do, instead of an empty or old result. When dictation can't start, it says why, such
  as "Earful didn't answer."
- If the speech engine crashes on the graphics card, the mic says "GPU crashed · now on CPU" and offers Settings,
  where "Run on" shows the CPU and you can switch back. Saving the settings never puts the graphics card back by
  itself.
- Setup also checks Earful's speech engine after unpacking: if a file of it is missing or changed, it installs
  nothing and asks you to run setup again. When this system can't run Earful's speech engine (no seccomp, for
  example), setup says so and what is missing, and leaves your Earful as it was.
- Uninstall asks "Also delete Earful, its speech models and its log?", and deletes Earful's log too when you say
  yes.
- When you update from 0.1.7, setup and the settings say "Earful 0.2.0 is available" and offer "Update Earful".
  Dictation keeps working with the older Earful until you update. An `earful` on your PATH (one you
  installed with Nix, for example) is yours to update; the mod uses it as it is.

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful, the local dictation service: setup installs 0.2.0 for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that; the crash protection, the
  log and the GPU crash notice need 0.2.0.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`) and seccomp, which every mainstream Linux distribution has. macOS and Windows are not
  supported yet.

### Install

```sh
curl -fsSL https://github.com/dafrick/herdr-voice/releases/download/herdr-voice-v0.1.8/install.sh | sh
```

Or by hand:

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: setup". Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.8/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice \
  --signer-workflow dafrick/herdr-voice/.github/workflows/herdr-voice-release.yml \
  --source-ref refs/tags/herdr-voice-v0.1.8 && echo verified
```

## 0.1.7

A release of herdr-voice that installs Earful 0.1.2, so dictated text always arrives as one line, and that tightens
how the mod installs Earful.

### Changes since 0.1.6

- Setup installs Earful 0.1.2. Dictated text now always arrives as one line, so a line break in it can never act as
  Enter and send a half-finished prompt. That holds when it is pasted into a terminal, copied to the clipboard and
  kept for later. Each run of line breaks becomes one space; when lines were joined, the mic says "Joined into one
  line".
- With Earful 0.1.2, only Earful's config file says which web pages may talk to Earful, as such a page is fully
  trusted. No program can add one over Earful's connection any more; `earful config set
  clients.allowed_origins=...` still works and applies when Earful next starts.
- If setup installed an older Earful for you, setup and the settings say "Earful 0.1.2 is available" and offer
  "Update Earful". Dictation keeps working with the older Earful until you update. An `earful` on your PATH (one you
  installed with Nix, for example) is yours to update; the mod uses it as it is.
- Hardening from a security review:
  - Setup downloads Earful only from the exact release address `earful.lock.json` pins (no other path on GitHub,
    no `..` in it), only over HTTPS, and at most 200 MiB, then checks it against the pinned checksum as before.
  - A relative `XDG_DATA_HOME` or `XDG_CONFIG_HOME` is ignored, as the XDG spec says and Earful does, so the mod
    installs Earful, and uninstall finds Earful's settings, where Earful looks for them.
  - The mod's test-only switch is gone from the released mod: it no longer reads `HERDR_JOURNEY_SANDBOX`, and no
    environment variable turns its test hooks on.

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful, the local dictation service: setup installs 0.1.2 for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that; one-line text and allowed
  origins only from the config file need 0.1.2.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

```sh
curl -fsSL https://github.com/dafrick/herdr-voice/releases/download/herdr-voice-v0.1.7/install.sh | sh
```

Or by hand:

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: setup". Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.7/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice \
  --signer-workflow dafrick/herdr-voice/.github/workflows/herdr-voice-release.yml \
  --source-ref refs/tags/herdr-voice-v0.1.7 && echo verified
```

## 0.1.6

A release of herdr-voice with a one-line installer. It still installs Earful 0.1.1.

### Changes since 0.1.5

- A one-line installer: `curl -fsSL https://github.com/dafrick/herdr-voice/releases/latest/download/install.sh | sh`.
  Each release now carries `install.sh`, with its version written in and listed in `SHA256SUMS`. It checks the zip
  against `SHA256SUMS` (and its build provenance when gh 2.49 or newer is logged in), installs the mod into
  `~/.config/herdr-app/mods/herdr-voice` (or under `HERDR_APP_HOME`), replacing an older install, and runs
  `herdr-app check` on it. It needs no root.
- The README starts with how to install: a line to give your coding agent, then the installer.

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful, the local dictation service: setup installs 0.1.1 for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that; `large-v3-turbo` needs 0.1.1.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

```sh
curl -fsSL https://github.com/dafrick/herdr-voice/releases/download/herdr-voice-v0.1.6/install.sh | sh
```

Or by hand:

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: setup". Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.6/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice \
  --signer-workflow dafrick/herdr-voice/.github/workflows/herdr-voice-release.yml && echo verified
```

## 0.1.5

A release of herdr-voice that can remove itself cleanly with "Voice: uninstall", adds "Voice: setup" to the palette
and renames "Voice: start or finish" to "Voice: start/stop dictation". It still installs Earful 0.1.1.

### Changes since 0.1.4

- "Voice: uninstall" in the palette removes herdr-voice. It asks once, "Also delete Earful and its speech models?",
  then removes what setup and the settings added, each only if it is still the mod's: the key in `keys.json`, the
  layout copies (older versions' too) and their options in `settings.json`, the mic in your own layouts, Earful's
  service if setup installed it and, if you said yes, Earful's folders. It says what it removed, then deletes the
  mod. An `earful` you installed yourself (with Nix, say) is never removed.
- Setup's copies of Herdr's layouts are now named `main-herdr-voice`, `terminals-herdr-voice` and so on. When that
  name is taken by something that is not the mod's (a layout, or options a deleted copy left in `settings.json`), the
  copy is `main-herdr-voice-2`, and so on: "Add the mic" no longer fails with "main-mic already has layout options in
  settings.json". Copies made by older versions (`main-mic`, `terminals-key`) keep working.
- The palette has "Voice: setup", which opens setup, also to run it again. "Voice: start or finish" is now "Voice:
  start/stop dictation" (still `herdr-voice.toggle`, so your key keeps working). Until setup has ended, "Voice:
  settings" and the mod's other entries open setup instead of failing, once setup has been opened; on a fresh install
  only "Voice: setup" works, as Herdr runs no other entry before the mod has run.
- "Voice: start/stop dictation" no longer opens the settings in a layout that never had a copy of the mod (in 0.1.4,
  "Voice: start or finish" did, offering "Add the mic"): there Herdr answers it with an unknown command, as it does
  the key. Use "Voice: setup" there. In a layout you said "Not here" to, it still opens the settings with "Add the
  mic", and "Voice: uninstall" works there too.
- The README's manual uninstall steps include the copies' entries in `settings.json`.

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful, the local dictation service: setup installs 0.1.1 for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that; `large-v3-turbo` needs 0.1.1.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: setup". Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.5/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
```

## 0.1.4

A release of herdr-voice for Earful 0.1.1, which adds the `large-v3-turbo` model, and with a new card on the
herdr.dev/mods gallery. It installs Earful 0.1.1; large-v3-turbo needs it.

### Changes since 0.1.3

- The model choice in setup and the settings offers `large-v3-turbo` (1.6 GB), Earful 0.1.1's new model, with the
  hint "Most accurate. Slow on most laptops. Runs on the CPU." Sizes of 1 GB or more are shown in GB. While it is the
  selected model, the line under "Run on" says "Now on the CPU (large-v3-turbo runs on the CPU)", as Earful runs it
  on the CPU whatever "Run on" is set to. `base` stays the default.
- If setup installed Earful 0.1.0 for you, setup and the settings say "Earful 0.1.1 is available" and offer "Update
  Earful". Dictation keeps working with 0.1.0 until you update. An `earful` on your PATH (one you installed with
  Nix, for example) is yours to update; the mod uses it as it is.
- The card on herdr.dev/mods is titled "herdr-voice: security-minded local dictation for Herdr on Linux". Its
  picture shows the mod's name and that tagline, then three states of the mic side by side, idle, recording and
  done, joined by hand-drawn arrows labelled "hit record" and "stop", and the dictated text under them. The social
  pictures carry the same tagline.

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful, the local dictation service: setup installs 0.1.1 for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that; `large-v3-turbo` needs 0.1.1.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: start or finish", which opens setup the first time. Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.4/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
```

## 0.1.3

A fix release of herdr-voice for the herdr.dev/mods gallery's card. It needs the same Earful, 0.1.0.

### Changes since 0.1.2

- The gallery card shows a picture again: the gallery only accepts a static PNG. The card is now a still of the
  mic after a dictation, with "Talk to your agent, right in Herdr." in the prompt and the check mark, in the dark
  theme, at 960 x 600. 0.1.0 to 0.1.2 shipped an animated PNG, for which the gallery showed no picture; the
  animated preview that 0.1.0's notes describe never showed there.

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful 0.1.0, the local dictation service. Setup installs it for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: start or finish", which opens setup the first time. Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.3/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
```

## 0.1.2

A release of herdr-voice for the herdr.dev/mods gallery's dark look. It needs the same Earful, 0.1.0.

### Changes since 0.1.1

- The gallery card and the README's pictures (the demo, where the mic sits, setup and the settings) show Herdr's
  dark theme, as herdr.dev and most of the gallery's cards do. The mod itself is unchanged: it follows Herdr's
  light or dark theme, as before.
- The gallery card's blurb says "64-bit Intel/AMD and ARM": the gallery dropped the underscore from "x86_64".
- The gallery folder keeps the mod's `keys.json` (Ctrl+Space for "Voice: start or finish") beside `RECIPE.md`,
  where herdr.dev/mods and Herdr's install steps look for it, so an install from the gallery merges the key. It
  still asks before replacing a key you use, and setup leaves a key that is already bound alone. The release zip
  is laid out as before, so the install steps below are unchanged.

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful 0.1.0, the local dictation service. Setup installs it for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: start or finish", which opens setup the first time. Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.2/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
```

## 0.1.1

A fix release of herdr-voice, from a trial install through the herdr.dev/mods gallery. It needs the same Earful,
0.1.0.

### Changes since 0.1.0

- The gallery card says all the network use: the Earful release from GitHub, plus the speech models you pick, which
  Earful downloads from Hugging Face, both checked against pinned checksums, plus the local connection to Earful.
  0.1.0's card named only the Earful download.
- On NixOS, setup's install message gives `nix profile install`, which older Nix takes too, and says that Nix builds
  Earful from source, which takes a few minutes. The README gives the same command.
- Skipping the practice after it failed no longer leaves "The practice dictation failed" above "You're set".

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful 0.1.0, the local dictation service. Setup installs it for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: start or finish", which opens setup the first time. Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.1/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
```

## 0.1.0

The first stable release of herdr-voice.

### What it does

herdr-voice adds voice dictation to herdr-app. Click the mic or press a key (Ctrl+Space), speak, and the text lands in
the agent's input box in the pane you started in. It is not sent; you press Enter yourself. Speech is turned into
text on your machine, by Earful, the local dictation service.

### What this release contains

- The mic, the key, the palette entries ("Voice: start or finish", "Voice: settings" and others) and the popup.
- First-run setup: it installs Earful, downloads a speech model, binds the key, adds the mic and lets you practise.
- The settings: microphone, model, language, recording limit, replacement rules, "Clear copied text" and "Run on"
  (Automatic, CPU or GPU).

### Changes since 0.1.0-rc.4

- The README is shorter, with pictures of setup and the settings; how to install, on NixOS too, and uninstall is
  in the root README.
- The card for herdr.dev/mods is titled "herdr-voice: local dictation for Herdr on Linux", and shows an animated
  preview of the mic as you dictate, with the prompt filling in, and a picture of where the mic sits in the layout.
- It needs Earful 0.1.0.

The changes in each release candidate are in its section below.

### What you need

- herdr-app 0.1.21 (the version this release was tested with) or newer, from https://herdr.dev/download.
- Earful 0.1.0, the local dictation service. Setup installs it for you and checks the download against a pinned
  checksum first. If you already have a fitting `earful` on your PATH, it uses that. If you set up an earlier
  version, the settings offer to update it.
- Linux only (x86_64 and aarch64), glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA
  (`libasound.so.2`). macOS and Windows are not supported yet.

### Install

```sh
mkdir -p ~/.config/herdr-app/mods
unzip herdr-voice-*.zip -d ~/.config/herdr-app/mods/herdr-voice
herdr-app check ~/.config/herdr-app/mods/herdr-voice
```

Then open the palette and run "Voice: start or finish", which opens setup the first time. Another Herdr home,
NixOS and uninstalling: [Install](https://github.com/dafrick/herdr-voice/blob/herdr-voice-v0.1.0/README.md#install)
in the README.

### Verify your download

Put the zip and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
```


## 0.1.0-rc.4

Fourth pre-release of herdr-voice, for Earful 0.1.0-rc.4: choose what Earful runs on in the settings.

### Changes since 0.1.0-rc.3

- The settings have "Run on": Automatic, CPU or GPU, with a line saying what Earful runs on now. Pick CPU when the
  GPU is slower than the CPU, as on some older laptops. Save restarts Earful to apply it. Shown with an Earful that
  has the setting (protocol 1.3); one without GPU support (Nix) shows "CPU (this Earful has no GPU support)" instead.
- After that restart the settings connect to Earful again as after any dropped connection, and say "Couldn't reach
  Earful" with Retry if it does not come back.

### What you need

- herdr-app 0.1.21 (the version this release was tested with), from https://herdr.dev/download.
- Earful 0.1.0-rc.4, the local dictation service. Setup installs it for you and checks the download against a
  pinned checksum first. If you already have a fitting `earful` on your PATH, it uses that. If you set up an
  earlier release candidate, the settings offer to update it.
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
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
```

## 0.1.0-rc.3

Third pre-release of herdr-voice, for Earful 0.1.0-rc.3 and its new speech engine, transcribe.cpp.

### Changes since 0.1.0-rc.2

- The settings have "Clear copied text": how long Earful leaves what it copied on the clipboard (5 minutes by
  default, "Keep" for never), shown with an Earful that has the setting. Copy then says when it clears, for example
  "Copied ✓ · clears in 5 min".
- Connecting to Earful tries again, up to three times, when Earful closes the connection before it answers: on a
  busy machine the first try could otherwise end in "Couldn't start Earful".
- Save in the settings works again: it showed "cx is no longer valid: …" after saving, and Copy and Insert again
  could too. When saving fails, the settings say why in plain words.
- Enter in the recording limit saves, as Enter does elsewhere in the settings.
- "Remove the mic" and "Add the mic" say they worked ("Mic removed ✓", "Mic added ✓"). They take effect at once, so
  Save stays off.
- Without the mic, a dictation's progress and messages show again where the mic would be: a layout you switch to
  that has no mic gets that spot, and says once "This layout has no mic" with "Add the mic" and "Not here".
  Removing the mic or skipping it in setup says so once too, with "Settings".
- The spot is an invisible float written into your own layout's file. Herdr's "Terminals" and "Herdr 98" take no
  changes, so switching to one shows a new copy instead, "Terminals + key" or "Herdr 98 + key", which appears in
  your layout list. Herdr's "Herdr" gets no spot: there the key dictates and herdr notifications show it
  (Starting, Recording, Transcribing, then the result; a click cancels), and say how to add the mic. "Not here"
  (or "Voice: no mic spot in this layout") keeps the spot out of a layout.
- "Voice: press the message's button" in the palette runs a message's button by key.
- On a busy machine, the settings' microphone list no longer closes, and Copy no longer fails, when the popup's
  connection to Earful drops while the live levels run (#47). herdr-app closes the connection of a mod that falls
  8 messages behind in reading; the popup now connects again by itself, waiting a little longer after each drop,
  and the list's levels go on. Copy and Clear try again on the new connection; Insert again and Save only when
  their request never left, and otherwise say they couldn't confirm it, so you can check before you try again.
  The log says why each connection closed.
- A dictation survives such a drop of the mic's connection: the mic connects again while Earful runs, and the key
  or × pressed meanwhile still finishes or cancels it. "Dictation lost · Earful stopped" shows only when Earful
  really stopped.
- Setup connects again by itself after a drop too, and its microphone test goes on.
- A dictation whose mic went away (you switched layouts, or herdr restarted) is finished by the next press of the
  key, which used to say "Busy" until it timed out. Cancel while it starts is no longer lost.
- Setup's "Try it" window no longer covers the mic. With herdr zoomed in, it ran off the right edge and over the
  mic; at any zoom it now sits above the mic with a small gap, or beside it, or smaller, when the window is small.

### What you need

- herdr-app 0.1.21 (the version this release was tested with), from https://herdr.dev/download.
- Earful 0.1.0-rc.3, the local dictation service. Setup installs it for you and checks the download against a
  pinned checksum first. If you already have a fitting `earful` on your PATH, it uses that. If you set up an
  earlier release candidate, the settings offer to update it.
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
`gh attestation verify` needs gh 2.49 or newer; it prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify herdr-voice-*.zip -R dafrick/herdr-voice && echo verified
```

## 0.1.0-rc.2

Second pre-release of herdr-voice, with fixes from the first trial of rc.1.

### Changes since 0.1.0-rc.1

- The popup's microphone setting is a list of the microphones with live levels ("Listen again"); picking one saves
  it. Right-click on the mic, "Choose microphone" and "Change" open it.
- The settings have a "Toggle key" row to pick another key; before, only `keys.json` could change it.
- "Run setup again" in the settings goes through setup once more. It asks first if you have unsaved settings or a
  model download running.
- Setup says why it installs Earful, lets you pick the toggle key from a list, and has you practise with the real
  mic and key in a small window above the mic. It ends with Done.
- Earful stopping mid-dictation says "Dictation lost · Earful stopped", not "Discarded".
- The palette entries are now "Voice: start or finish", "Voice: cancel" and "Voice: settings" (were "Dictate: …"
  and "Dictation: set up, last result and settings"). Until setup has ended, "Voice: start or finish" opens setup
  instead of an error.
- "Add the mic" works again after the mic was removed on rc.1 (it switches to your "Herdr + mic" copy).
- "Insert again" after the pane closed inserts into the focused terminal.
- A microphone lost before you spoke says "Lost the microphone", not "Didn't hear anything".
- The popup's "Couldn't reach Earful" has Retry, and the popup connects again by itself when Earful drops it.
- Setup waits up to 10 seconds for Earful to start (was 2), and if it still can't, says why once ("Couldn't start
  Earful: The service did not start within 10 seconds").
- On NixOS, setup gives the Nix install line when the downloaded Earful can't find `libasound.so.2`.
- "Remove the mic" keeps the key working: a dictation's progress and messages show where the mic was, then go
  away, instead of as herdr notifications. The settings offer "Add the mic" whenever the mic isn't shown.
- The mic's words (Starting, Transcribing, messages and their buttons) are larger: 14 px, up from 12.
- In the settings, Model is a list of every size with its download size. Picking one that isn't installed
  downloads it, with progress and Cancel download. Language is a list of names.
- Closing the settings with unsaved changes asks "Save changes?". Save is off while nothing has changed, and
  Copy, Insert again and Save say "Copied ✓", "Inserted ✓" and "Saved ✓" when they work.
- If you set up with rc.1, dictation keeps working on Earful 0.1.0-rc.1, and the settings (and setup) offer "Update
  Earful" to move to 0.1.0-rc.2 and restart the service once it is idle. An `earful` on your PATH is still left to
  you.

### What you need

- herdr-app 0.1.21 (the version this release was tested with), from https://herdr.dev/download.
- Earful 0.1.0-rc.2, the local dictation service. On a new install, setup installs it for you and checks the
  download against a pinned checksum first. If you already have a fitting `earful` on your PATH, it uses that.
  If you set up rc.1, the settings offer to update it.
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
