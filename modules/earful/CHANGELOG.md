# Change log

One `## <version>` section per release, exactly the version (no date). The section is the release's notes.

## 0.2.0

Earful 0.2.0 runs its speech engine as a separate, locked-down helper program: a crash costs only that one
dictation, your files and recordings are better protected, and Earful keeps a small log that says why something
failed.

### What Earful is

Earful is a local dictation service. It records from your microphone, turns speech into text on your machine with
Whisper, run by the transcribe.cpp engine in a locked-down helper program, and hands the text to the app that asked
for it. Models are downloaded once and checked against a SHA-256 built into Earful. It has no window of its own:
other tools talk to it over a local WebSocket protocol or the `earful` command. The herdr-voice mod for herdr-app is
its first user; this release was tested with it in herdr-app 0.1.21.

### What this release contains

- Everything in 0.1.2, with the changes below.
- The WebSocket protocol 1.5.0, with its schema (`earful.openrpc.json`, attached to this release). Clients of 1.0 to
  1.4 still work.
- One tarball per architecture: one `earful` and, in its `libexec/` folder, the speech engine builds (for any CPU,
  x86-64-v3 on x86_64, and Vulkan), with the list of their checksums. Earful picks one for your CPU and GPU, and
  runs a build only if it matches that list.

### Changes since 0.1.2

- Dictation keeps working after the speech engine crashes or hangs: you lose only that one dictation, which ends as
  "Couldn't transcribe" with what happened, and the next one starts fresh. The engine now runs as a separate helper
  program.
- Your recordings and files are better protected: that helper cannot go online, run other programs or change your
  files, and on most systems it can read only your speech models. On a system without the needed kernel feature
  (Landlock), it uses only the processor and its log says so.
- If the speech engine crashes on the graphics card, Earful redoes that dictation on the processor, switches to it
  from then on and tells you how to switch back.
- A speech model that crashes the engine three times in a row is set aside until the file changes or Earful
  restarts, so one bad file cannot break every dictation.
- A broken install is reported as one: Earful asks you to reinstall it, and the herdr-voice mod refuses to install
  a broken download, instead of failing later.
- When a dictation fails, Earful says what happened in one plain sentence and what you can do, such as "The speech
  engine stopped unexpectedly." or "Earful's install is broken; run Voice: setup to reinstall it." The technical
  details go to its log.
- No other program of yours can read Earful's memory, such as your dictated text or its access token.
- You can see why something failed: Earful keeps a small log at `~/.local/state/earful/earful.log`, without anything
  you said. Before, its messages were lost when the herdr-voice mod started it. When you uninstall herdr-voice
  and also delete Earful, the log goes too.
- A model download from a server that sends too much data is always refused; before, it was sometimes installed.
  When a server sends a whole model but never ends the download, Earful installs it once the download times out
  (up to about two minutes) instead of right away.

**For developers**

- The WebSocket protocol is 1.5.0: a new note, `gpu_fallback`, says the GPU speech engine crashed, so Earful runs on
  the CPU and saved `backend = "cpu"`. Clients of 1.0 to 1.4 still work; they skip a note they do not know.
- The engine is `earful-transcribe`: the tarball has one `earful` per architecture and, in `libexec/`, the engine
  builds (CPU, x86-64-v3 on x86_64, Vulkan); the Nix package puts them in `libexec/earful/`. Earful no longer
  starts another build of itself. The GPU build runs only with Landlock.
- `earful version --json` lists the engine builds and the sandbox each gets under `worker` (`cpu_features` moved
  there, to each build), and fails with `broken_install` (a build missing, changed or not of this version),
  `worker_unavailable` (this system lacks what the engine needs, such as seccomp) or `no_proc`; a dictation then
  ends with `error_internal`.
- The log is `$XDG_STATE_HOME/earful/earful.log` (0600, moved to `earful.log.1` past 1 MiB), each line with the UTC
  time in front; `earful version --json` names it as `log`.
- A dictation's `detail` is one plain sentence, naming a step in the herdr-voice mod where there is one; the chain
  of errors behind it goes to the log, with the dictation's id.
- The service is not dumpable, so other processes of the same user cannot open its `/proc/<pid>/mem` or `environ`.

### Install

[Earful's README](https://github.com/dafrick/herdr-voice/blob/earful-v0.2.0/modules/earful/README.md#install) has the
steps. On NixOS the tarball does not run, as it cannot find `libasound.so.2`; install Earful with Nix there (it builds
from source in a few minutes). Keep the tarball's folder together: `earful` needs the `libexec/` folder next to it.

### Verify your download

Put the tarball and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` (gh 2.49 or newer) prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify earful-*-linux-$(uname -m).tar.gz -R dafrick/herdr-voice \
  --signer-workflow dafrick/herdr-voice/.github/workflows/earful-release.yml \
  --source-ref refs/tags/earful-v0.2.0 && echo verified
```

Both cover everything in the tarball, the speech engine builds in `libexec/` included. Earful also checks each
engine build against `libexec/earful-transcribe.sha256` before it runs it, and refuses one that does not match.

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA (`libasound.so.2`).
- The speech engine's lock-down needs seccomp, which every mainstream Linux distribution has; without it Earful
  won't run, and setup says so. Where the kernel also has Landlock on, it limits what the engine can read and lets
  Earful use the GPU; without it Earful runs on the CPU, protects your files less, and says so in its log.
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU. For a GPU slower than the CPU,
  `earful config set backend=cpu` runs Earful on the CPU from its next start. `large-v3-turbo` runs on the CPU
  whatever the setting.
- macOS and Windows are not supported yet.

### Supply-chain audits

Every dependency is covered by cargo-vet, and no audit awaits human review (audits written by AI agents count only
once the owner has approved them). New in this release are the crates that lock the speech engine down: landlock
0.4.8 and seccompiler 0.5.0, with landlock's enumflags2 and enumflags2_derive 0.7.12. Their AI-agent audits and the
deep-audit report
[`supply-chain/reviews/sandbox.md`](https://github.com/dafrick/herdr-voice/blob/earful-v0.2.0/modules/earful/supply-chain/reviews/sandbox.md)
were approved by the owner on 2026-12-27. The exemptions are unchanged since 0.1.0: 17 crates (18 exemptions;
`jni-sys` has two versions) stay exempt, most of them for Windows, macOS, Android, WebAssembly, UEFI or Redox; no
release target builds any of them. They are listed in
[`supply-chain/config.toml`](https://github.com/dafrick/herdr-voice/blob/earful-v0.2.0/modules/earful/supply-chain/config.toml).

## 0.1.2

Earful 0.1.2 makes dictated text always arrive as one line, and lets only the config file say which web pages may
talk to Earful.

### What Earful is

Earful is a local dictation service. It records from your microphone, turns speech into text on your machine with
Whisper, run by the transcribe.cpp engine, and hands the text to the app that asked for it. Models are downloaded once
and checked against a SHA-256 built into Earful. It has no window of its own: other tools talk to it over a local
WebSocket protocol or the `earful` command. The herdr-voice mod for herdr-app is its first user.

### What this release contains

- Everything in 0.1.1, with the fixes below.
- The WebSocket protocol 1.4.1, with its schema (`earful.openrpc.json`, attached to this release). Clients of 1.0 to
  1.4.0 still work, except that `config.set` on `clients` now returns `invalid_config` (see below).
- One tarball per architecture, as in 0.1.1: several builds (baseline, Vulkan and, on x86_64, x86-64-v3), of which
  `earful` picks the best one for your CPU and GPU; the `backend` setting (`auto`, `cpu` or `gpu`) overrides that
  choice.

### Changes since 0.1.1

- Dictated text is always one line, so a line break in it can never act as Enter. This holds in a herdr terminal
  (also when the program there has bracketed paste on), on the clipboard (the `clipboard` sink, the fallback and
  Copy), from the `return` sink and in the kept result. Each run of line breaks becomes one space, and line breaks at
  the start and end are dropped. A result kept by Earful 0.1.1 with line breaks is read as one line. The `return`
  sink's text has its control characters removed, but bidirectional controls stay, so it is not fully sanitised:
  remove them before you type or show it.
- Only the config file sets which web origins may talk to Earful, as such an origin is fully trusted. `earful config
  set clients.allowed_origins=...` still works: it writes the config file, and the origins apply when Earful next
  starts. Over the protocol, `config.set` now refuses a change to `clients` (`invalid_config`), and it no longer
  overwrites origins written to the file meanwhile.
- Protocol 1.4.1: the outcome notes `joined_lines` when lines were joined, and the schema says that an allowed origin
  is fully trusted and that the `return` sink's text is not fully sanitised.

### Install

[Earful's README](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.2/modules/earful/README.md#install) has the
steps. On NixOS the tarball does not run, as it cannot find `libasound.so.2`; install Earful with Nix there (it builds
from source in a few minutes).

### Verify your download

Put the tarball and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` (gh 2.49 or newer) prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify earful-*-linux-$(uname -m).tar.gz -R dafrick/herdr-voice \
  --signer-workflow dafrick/herdr-voice/.github/workflows/earful-release.yml \
  --source-ref refs/tags/earful-v0.1.2 && echo verified
```

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA (`libasound.so.2`).
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU. For a GPU slower than the CPU,
  `earful config set backend=cpu` runs Earful on the CPU from its next start. `large-v3-turbo` runs on the CPU
  whatever the setting.
- macOS and Windows are not supported yet.

### Supply-chain audits

Unchanged since 0.1.0, as no dependency changed: every dependency is covered by cargo-vet, and no audit awaits human
review (audits written by AI agents count only once the owner has approved them, and the owner has approved them
all). 17 crates (18 exemptions; `jni-sys` has two versions) stay exempt, most of them for Windows, macOS, Android,
WebAssembly, UEFI or Redox; no release target builds any of them. The deep-audit reports in `supply-chain/reviews/`
still await the owner's review. The exemptions are listed in
[`supply-chain/config.toml`](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.2/modules/earful/supply-chain/config.toml).

## 0.1.1

Earful 0.1.1 adds the large-v3-turbo model.

### What Earful is

Earful is a local dictation service. It records from your microphone, turns speech into text on your machine with
Whisper, run by the transcribe.cpp engine, and hands the text to the app that asked for it. Models are downloaded once
and checked against a SHA-256 built into Earful. It has no window of its own: other tools talk to it over a local
WebSocket protocol or the `earful` command. The herdr-voice mod for herdr-app is its first user.

### What this release contains

- Everything in 0.1.0, and a new model, `large-v3-turbo` (1.6 GB): the most accurate Earful offers. It always runs
  on the CPU.
- The WebSocket protocol 1.4.0, with its schema (`earful.openrpc.json`, attached to this release). Clients of 1.0 to
  1.3 still work; they ignore the new `cpu_only` flag.
- One tarball per architecture, as in 0.1.0: several builds (baseline, Vulkan and, on x86_64, x86-64-v3), of which
  `earful` picks the best one for your CPU and GPU; the `backend` setting (`auto`, `cpu` or `gpu`) overrides that
  choice.

### Changes since 0.1.0

- A new model, `large-v3-turbo` (1.6 GB, multilingual only): the most accurate Earful offers, above all beyond
  English, and the slowest. On a 4-core laptop CPU it takes about 19 s to turn 5 s of speech into text (`medium` 12 s,
  `base` 1.2 s), so it suits a fast CPU. It is the official whisper.cpp `ggml-large-v3-turbo.bin` (f16), from the same
  pinned commit as the other models, checked against its SHA-256. `base` stays the default.
- `large-v3-turbo` always runs on the CPU, whatever the `backend` setting, because the engine's Vulkan path gives wrong
  text for large models (an upstream report is pending). Earful logs it when it loads the model, and `earful models
  list` marks it "(runs on the CPU)".
- Protocol 1.4.0 (compatible with 1.0 to 1.3 clients): `models.list` marks such a model `cpu_only`. A client older
  than 1.4.0 does not know it and may still say Earful runs on the GPU while `large-v3-turbo` runs on the CPU; the
  herdr-voice mod pins its own Earful, so this shows only where versions are mixed by hand (such as with Nix).

### Install

[Earful's README](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.1/modules/earful/README.md#install) has the
steps. On NixOS the tarball does not run, as it cannot find `libasound.so.2`; install Earful with Nix there (it builds
from source in a few minutes).

### Verify your download

Put the tarball and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` (gh 2.49 or newer) prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify earful-*-linux-$(uname -m).tar.gz -R dafrick/herdr-voice && echo verified
```

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA (`libasound.so.2`).
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU. For a GPU slower than the CPU,
  `earful config set backend=cpu` runs Earful on the CPU from its next start. `large-v3-turbo` runs on the CPU
  whatever the setting.
- macOS and Windows are not supported yet.

### Supply-chain audits

Unchanged since 0.1.0, as no dependency changed: every dependency is covered by cargo-vet, and no audit awaits human
review (audits written by AI agents count only once the owner has approved them, and the owner has approved them
all). 17 crates (18 exemptions; `jni-sys` has two versions) stay exempt, most of them for Windows, macOS, Android,
WebAssembly, UEFI or Redox; no release target builds any of them. The deep-audit reports in `supply-chain/reviews/`
still await the owner's review. The exemptions are listed in
[`supply-chain/config.toml`](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.1/modules/earful/supply-chain/config.toml).

## 0.1.0

The first stable release of Earful.

### What Earful is

Earful is a local dictation service. It records from your microphone, turns speech into text on your machine with
Whisper, run by the transcribe.cpp engine, and hands the text to the app that asked for it. Models are downloaded once
and checked against a SHA-256 built into Earful. It has no window of its own: other tools talk to it over a local
WebSocket protocol or the `earful` command. The herdr-voice mod for herdr-app is its first user.

### What this release contains

- The `earful` service and command: dictation, model downloads, settings, replacement rules, and delivery to a herdr
  terminal, the clipboard or the client.
- The WebSocket protocol 1.3.0, with its schema (`earful.openrpc.json`, attached to this release).
- One tarball per architecture. It holds several builds (baseline, Vulkan and, on x86_64, x86-64-v3), and `earful`
  picks the best one for your CPU and GPU; the `backend` setting (`auto`, `cpu` or `gpu`) overrides that choice.
- Known limit: the `tiny` model on an Intel integrated GPU (Vulkan) can miss speech in heavy noise, giving other
  words where the CPU and other GPUs hear the speech; `base`, the default, is not affected. Measured on an Intel HD
  P630.

### Changes since 0.1.0-rc.4

- The README's status says 0.1.0, no longer a pre-release.
- No Earful cargo-vet audit awaits human review now: the owner approved the last one, dasp_sample 0.11.0.

The changes in each release candidate are in its section below.

### Install

[Earful's README](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.0/modules/earful/README.md#install) has the
steps. On NixOS the tarball does not run, as it cannot find `libasound.so.2`; install Earful with Nix there (it builds
from source in a few minutes).

### Verify your download

Put the tarball and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` (gh 2.49 or newer) prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify earful-*-linux-$(uname -m).tar.gz -R dafrick/herdr-voice && echo verified
```

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA (`libasound.so.2`).
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU. For a GPU slower than the CPU,
  `earful config set backend=cpu` runs Earful on the CPU from its next start.
- macOS and Windows are not supported yet.

### Supply-chain audits

Every dependency is covered by cargo-vet, and no audit awaits human review: audits written by AI agents count only once
the owner has approved them, and the owner has approved them all. Of the eight critical crates accepted unaudited for
the first release candidate, six are audited or trusted now (ADR 0020); whisper-rs and whisper-rs-sys are gone with the
engine. 17 crates (18 exemptions; `jni-sys` has two versions) stay exempt, most of them for Windows, macOS, Android,
WebAssembly, UEFI or Redox; no release target builds any of them. The deep-audit reports in `supply-chain/reviews/`
still await the owner's review. The exemptions are listed in
[`supply-chain/config.toml`](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.0/modules/earful/supply-chain/config.toml).

## 0.1.0-rc.4

Fourth pre-release of Earful, with a setting for what it runs on.

### Changes since 0.1.0-rc.3

- A setting chooses what Earful runs on: `backend` = `auto` (the default: the GPU when one answers, else the CPU),
  `cpu` or `gpu` (the GPU, and the CPU with a warning in the log when none answers). For a GPU slower than the CPU,
  `earful config set backend=cpu` replaces setting `EARFUL_VARIANT`, which still wins for troubleshooting. It
  applies when Earful next starts, in every build: a Vulkan build with `cpu` loads models on the CPU, and a build
  without GPU support (Nix) with `gpu` runs on the CPU and says so in its log. Protocol 1.3.0 (compatible with 1.0
  to 1.2 clients) adds it to `config.get` and `config.set`, and `hello` lists `backends`, what this Earful can run
  on. Test scripts take `gpu_support`. `config.toml` holds it only when it is not `auto`, so 0.1.0-rc.3 can still read a config this
  version saved.

### Install

[Earful's README](https://github.com/dafrick/herdr-voice/blob/main/modules/earful/README.md#install) has the steps.
On NixOS the tarball does not run, as it cannot find `libasound.so.2`; install Earful with Nix there (it builds from
source in a few minutes).

### Verify your download

Put the tarball and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` (gh 2.49 or newer) prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify earful-*-linux-$(uname -m).tar.gz -R dafrick/herdr-voice && echo verified
```

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA (`libasound.so.2`).
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU. For a GPU slower than the CPU,
  `earful config set backend=cpu` runs Earful on the CPU from its next start.
- macOS and Windows are not supported yet.

### Supply-chain audits

Unchanged since 0.1.0-rc.3: every dependency is covered by cargo-vet; 17 crates (18 exemptions; `jni-sys` has two
versions) stay exempt, and no release target builds them. The audits of `transcribe-cpp`, `transcribe-cpp-sys` and
`transcribe-cpp-types` 0.6.0 were written by an AI agent and approved by the owner, as were the other AI-agent
audits on 2026-12-19; only `dasp_sample` 0.11.0 still awaits human review. The deep-audit reports in
`supply-chain/reviews/` await the owner's review. The full list is in
[`supply-chain/config.toml`](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.0-rc.4/modules/earful/supply-chain/config.toml).

## 0.1.0-rc.3

Third pre-release of Earful, the first with the transcribe.cpp speech engine.

### Changes since 0.1.0-rc.2

- Known limit: the `tiny` model on an Intel integrated GPU (Vulkan) can miss speech in heavy noise, giving other
  words where the CPU and other GPUs hear the speech; `base` is not affected. Measured on an Intel HD P630.
- Fix: transcription uses half the CPUs Earful may use (at least 1, at most 8), not all of them on a machine with 8
  or fewer. One other busy program no longer slows every step: in 0.1.0-rc.2 it made a transcription take 15 to 20
  times as long (#108).
- When the GPU is slower than the CPU, `EARFUL_VARIANT=cpu` (or `v3` on an x86-64-v3 CPU) runs Earful on the CPU.
- The speech engine is now transcribe.cpp 0.6.0, through the transcribe-cpp crates, instead of whisper.cpp
  through whisper-rs (ADR 0022). It runs the same Whisper and Silero VAD models, from the same files, and is
  faster on the CPU with less memory. Earful still loads only catalogue files that match their SHA-256; the new
  engine's loaders check more of a file, but ggml can still abort the service on a malformed model (see
  `supply-chain/reviews/speech.md`). The Vulkan build loads models onto the same GPU as before, the first one Vulkan lists
  that is not a software renderer. The engine knows language codes only, as the config always required (a full
  name such as `english` is refused). Text the model writes over a stretch with no sound is dropped,
  however sure the model is, since the new engine gives no confidence per word; quiet speech is still kept. The engine's log stays off. cargo-vet now holds audits of `transcribe-cpp`,
  `transcribe-cpp-sys` and `transcribe-cpp-types` 0.6.0, which the owner approved; the whisper-rs exemption
  and the whisper-rs-sys audit are gone. `cargo-deny` refuses whisper-rs, whisper-rs-sys and llama-cpp-sys-2,
  since two copies of ggml cannot share a binary.
- The service never runs with a `TRANSCRIBE_*` variable from the environment it is started in: the CLI and the
  release's start-up leave them out, and `earful serve` started by hand with one starts itself again without
  them. Earful also loads a model file only in the format its catalogue ships (ggml's), whatever its name:
  a GGUF file, a file it cannot read or anything else ends the dictation with `error_model`. The engine reads the
  very file that was checked.
- Fix: `event.state` events are at least 250 ms apart also on a busy machine. The gap counted from when the service
  decided to send, so a send the machine delayed could leave the next one a little closer; it now counts from when
  the event went out.
- Release builds always build the AWS-LC bundled with aws-lc-sys, never a system one they find, and run no
  bindgen. They see only an allowlist of environment variables, use no compiler cache, and no longer record
  herdr-voice's commit as ggml's. Each build's CPU level goes to the engine through `TRANSCRIBE_CMAKE_ARGS`, and
  the release checks the engine's libraries for it: no AVX instruction in a baseline build, AVX2 in the v3 one.
- A connection must send `hello` within 500 ms (was 2 s), and its first message may be at most 4 KiB. When 16
  connections wait for their `hello`, a new one closes the oldest instead of being refused, so idle sockets
  opened by another program can no longer keep clients out.
- Device names and the client names sessions show as their owner lose their control characters and are cut to 200
  and 64 characters. The CLI's text output drops control characters too, so nothing it prints can carry a terminal
  escape sequence.
- The CLI no longer trusts a `connection.json` that no running service holds the lock for (one left by a service
  that was killed): it removes the file and treats the service as not running (commands that need one start it),
  instead of connecting to whatever now listens on that port.
- The service writes one line on stderr when a connection that followed events ends, saying how: the client closed
  it (with its close code), went away, read too slowly, or sent what the protocol does not allow (#47).
- The selected Whisper model and the voice activity model are checked against their SHA-256 before they are
  loaded, not only after their download, and a file that changes after its check is not loaded. A damaged model
  now shows as not installed in `earful models list` and in the popup, which offer to install it again; a
  dictation with it ends with `error_model` and says it is damaged. Each file is hashed once: by its install, or
  in the background when the service starts or a model is selected.
- Protocol 1.2.0 (compatible with 1.0 and 1.1 clients): a new setting, `clipboard_clear_s` (default 300, 0 keeps
  the text). Text Earful put on the clipboard is cleared after that many seconds if nothing else was copied since,
  on X11 and through `wl-copy`, which is now used first on Wayland when a delay is set. On Wayland without
  `wl-copy` it stays until replaced, for now. `config.toml` holds the setting only when you change it, so 0.1.0-rc.2
  can still read a config this version saved; one with a delay of your own, rc.2 refuses, naming the key.
- `earful config set clipboard_clear_s=…` refuses, and says to run `earful service stop`, while an older Earful
  service that lacks the setting is still running, instead of reporting a value it never saved.
- The clipboard no longer falls back to `xclip` or `xsel`, which kept serving the text after Earful exited and
  told clipboard managers nothing. `wl-copy` is run with `--sensitive`, so clipboard managers that honour it leave
  the text out of their history (an older `wl-copy` without the flag is still used).
- The clipboard is used only on an X display of this machine (`ssh -X`'s `localhost:N` still works): with
  `DISPLAY` set to another host, this machine's own name included, the text would cross the network unencrypted, so the delivery is kept with
  `clipboard_unavailable` instead, and the outcome's `detail` says why.
- A `kept` because of the clipboard now says why in the outcome's `detail` (and in `Delivery.detail`).
- After the X server restarts, or another program stops Earful's X11 clipboard, the next copy reconnects instead of
  failing until Earful restarts.
- With a clear delay set, text copied through `wl-copy` is also cleared when the service exits, and a service that
  starts after a crash stops the `wl-copy` the crashed one left serving.
- `result.copy` removes control characters from the text, as every delivery already did.
- A service started by the CLI no longer inherits `WAYLAND_SOCKET`.
- Cancelling a model download, or stopping the service, ends a download at once, even while the server sends
  nothing. A download that receives less than 64 KiB in a minute is cut and retried, then fails, instead of running
  for ever.
- A download that stops unexpectedly reports `failed` instead of staying "downloading", deletes its partial file,
  and no longer stops later installs until a restart. Partial files a stopped or crashed service left are deleted
  when it starts.
- A cancel also ends a download that is still connecting or looking up the host, within a second.
- A download stops reading once the whole file is in, and a cut that came after real progress no longer uses up a
  retry, so a large model downloads over a link that drops now and then.
- Downloads offer only the X25519MLKEM768 and X25519 key exchanges (a server with neither fails at once with "the
  server doesn't support modern key exchange"), and no longer accept `cdn-lfs*.huggingface.co`, which Hugging Face
  no longer uses.

### Install

[Earful's README](https://github.com/dafrick/herdr-voice/blob/main/modules/earful/README.md#install) has the steps.
On NixOS the tarball does not run, as it cannot find `libasound.so.2`; install Earful with Nix there (it builds from
source in a few minutes).

### Verify your download

Put the tarball and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` (gh 2.49 or newer) prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify earful-*-linux-$(uname -m).tar.gz -R dafrick/herdr-voice && echo verified
```

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer (Ubuntu 22.04 or newer, for example), with ALSA (`libasound.so.2`).
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU, as it does with `EARFUL_VARIANT=cpu` or
  `v3` for a GPU slower than the CPU.
- macOS and Windows are not supported yet.

### Supply-chain audits

Every dependency is covered by cargo-vet. Since 0.1.0-rc.2 the owner reviewed the exemptions: 15 became audits the
owner approved, 18 crates are trusted at tier 1 and 13 at tier 2 (ADR 0020), and the whisper-rs exemption is gone
with the engine. 17 crates (18 exemptions; `jni-sys` has two versions) stay exempt; no release target builds them.
The audits of `transcribe-cpp`, `transcribe-cpp-sys` and `transcribe-cpp-types` 0.6.0 were written by an AI agent
and approved by the owner, as were the other AI-agent audits on 2026-12-19; only `dasp_sample` 0.11.0 still awaits
human review. The deep-audit reports in `supply-chain/reviews/` await the owner's review. The full list is in
[`supply-chain/config.toml`](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.0-rc.3/modules/earful/supply-chain/config.toml).

## 0.1.0-rc.2

Second pre-release of Earful.

### Changes since 0.1.0-rc.1

- Protocol 1.1.0 (still compatible with 1.0 clients): `event.result` always arrives before the `event.state` in which
  its dictation ends, so clients need not wait for the result after the end.
- Installing a model that is already installed (`models.install`, `earful models install`) checks its SHA-256 and
  downloads it again when it is damaged; `models.cancel` also cancels that check.
- `earful start` returns once the microphone records (it waits up to 15 seconds). When the microphone cannot be used,
  it fails with `error_mic` or `error_no_mic` and the detail, instead of printing an id.
- `earful start --json` has a new field, `state`: `recording`, `starting` (the microphone is still opening) or
  `ended`. `earful start --help` says what each means.
- `earful devices list` lists the input devices.
- ALSA's `null` device ("Discard all samples…") is no longer listed or used, also as the default: it filled the
  recording limit in under a second, and the dictation then could not be cancelled. A configured `null` falls back
  to the default. Any other device that sends audio much faster than real time ends the dictation with `error_mic`,
  saying it isn't a working microphone.
- A cancel while recording or while recording stops ends the dictation at once. The microphone closes in the
  background; the next dictation or device test waits up to 5 seconds for it, then fails saying the microphone is
  still being released, rather than open it twice.
- A microphone slow to send its first audio (a Bluetooth headset switching profile, a sound server waking from
  suspend) no longer ends the dictation at once with `no_speech` and `mic_lost`. It has 8 seconds; one that sends
  nothing by then ends with `error_mic`, saying it sent no audio, and `earful start` reports that itself.
- Fix: whisper.cpp's system info is read once. Concurrent calls to read it could corrupt the heap, which affected
  anyone loading models concurrently, not only tests.
- Test scripts have `first_audio_delay_ms`: the microphone opens at once and sends its first audio that late.
- A command that starts the service (`earful service connect`, `earful start`, …) waits up to 10 seconds for it,
  not 2, so a busy machine no longer reports "The service did not start within 2 seconds" while it comes up. A
  service that exits with an error before it serves is reported at once: "The service stopped before it started".
- Test scripts have `start_delay_ms`: `earful serve` takes that long before it listens.

### Install

[Earful's README](https://github.com/dafrick/herdr-voice/blob/main/modules/earful/README.md#install) has the steps.
On NixOS the tarball does not run, as it cannot find `libasound.so.2`; install Earful with Nix there (it builds from
source in a few minutes).

### Verify your download

Put the tarball and `SHA256SUMS` in one folder, then check the checksum and the build provenance.
`gh attestation verify` prints nothing and exits 0 when the file is verified:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify earful-*-linux-$(uname -m).tar.gz -R dafrick/herdr-voice && echo verified
```

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer, with ALSA (`libasound.so.2`).
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU.
- macOS and Windows are not supported yet.

### Supply-chain audits

Unchanged since 0.1.0-rc.1: every dependency is covered by cargo-vet, but 64 crates (65 exemptions; `jni-sys` has two
versions) are still exempted rather than audited, among them the eight critical ones the owner accepted on
2026-12-16 (cpal, alsa, alsa-sys, whisper-rs, whisper-rs-sys, aws-lc-rs, aws-lc-sys, ureq). The full list is in
[`supply-chain/config.toml`](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.0-rc.2/modules/earful/supply-chain/config.toml).
Audits written by AI agents are labelled as such and still await human review.

## 0.1.0-rc.1

First pre-release of Earful.

### What Earful is

Earful is a local dictation service. It records from your microphone, turns speech into text on your machine with
Whisper, and hands the text to the app that asked for it. It has no window of its own: other tools talk to it over a
local WebSocket protocol or the `earful` command. The herdr-voice mod for herdr-app is its first user.

### What this pre-release contains

- The `earful` service and command: dictation, model downloads, settings, replacement rules, and delivery to a herdr
  terminal, the clipboard or the client.
- The WebSocket protocol, with its schema (`earful.openrpc.json`, attached to this release).
- One tarball per architecture. It holds several builds, and `earful` picks the best one for your CPU and GPU.
- It is a release candidate. Expect rough edges; some planned tests and checks are not done yet.

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer, with ALSA (`libasound.so.2`).
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU.
- macOS and Windows are not supported yet.

### Verify your download

Put the tarball and `SHA256SUMS` in one folder, then check the checksum and the build provenance:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify earful-0.1.0-rc.1-linux-<arch>.tar.gz -R dafrick/herdr-voice
```

### Supply-chain audits

Every dependency is covered by cargo-vet, but 64 crates are still exempted rather than audited. Each exemption has
notes on what was reviewed. Many are not compiled on Linux; some are (for example futures-util, rustfft, x11rb,
wayland-backend, petgraph and nom). The full list is in
[`supply-chain/config.toml`](https://github.com/dafrick/herdr-voice/blob/earful-v0.1.0-rc.1/modules/earful/supply-chain/config.toml).

Eight of them are critical, and are not fully audited. The owner accepted them for this pre-release on 2026-12-16:

- cpal
- alsa
- alsa-sys
- whisper-rs
- whisper-rs-sys
- aws-lc-rs
- aws-lc-sys
- ureq

Audits written by AI agents are labelled as such ("AI-agent audit (not a human attestation; human review pending)").
They still await human review.
