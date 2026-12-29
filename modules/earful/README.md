# Earful

Earful is a local dictation service with no UI of its own. It records from your microphone, transcribes on your
machine with Whisper, and delivers the text where the client asks: a herdr terminal, the clipboard, or the client
itself. Any app can use it through its local WebSocket protocol or its `earful` command.

Status: 0.1.0. Install it as [Install](#install) says, and see its [change log](CHANGELOG.md) for what is in it
and its dependency audits. The plan is in
[`openspec/changes/add-voice-dictation/`](../../openspec/changes/add-voice-dictation/).

## What it is for

- Dictating into herdr-app through the [herdr-voice mod](../herdr-voice/README.md), its first UI.
- Dictating from any other tool that speaks its protocol or runs its CLI.

## Install

Earful runs on Linux, x86_64 and aarch64, with glibc 2.35 or newer and ALSA (`libasound.so.2`, which PipeWire and
PulseAudio provide). macOS and Windows follow later.

**On NixOS** the release tarball does not run: it cannot find `libasound.so.2` (`error while loading shared
libraries`). Install with Nix instead (below).

**From the release tarball.** Each Earful release on the [releases page](https://github.com/dafrick/herdr-voice/releases)
(tags `earful-v<version>`) has `earful-<version>-linux-<arch>.tar.gz`, where `<arch>` is `x86_64` or `aarch64` as
`uname -m` prints it, and `SHA256SUMS`. Put the two in one folder, then:

```sh
sha256sum --check --ignore-missing SHA256SUMS
tar -xzf earful-<version>-linux-<arch>.tar.gz
mkdir -p ~/.local/share/earful-install ~/.local/bin
mv earful-<version>-linux-<arch> ~/.local/share/earful-install/
ln -sf ~/.local/share/earful-install/earful-<version>-linux-<arch>/earful ~/.local/bin/earful
earful version
```

The folder holds `earful` and a `libexec/` folder with its speech engine builds (for any x86-64 or arm64 CPU,
x86-64-v3, Vulkan); it picks one from your CPU and GPU. Keep them together; a symlink to `earful` is fine. If your GPU is slower than your CPU, as on
some older laptops, run Earful on the CPU: `earful config set backend=cpu` (the others are `auto` and `gpu`). It
applies when Earful next starts: run `earful service stop`, and the next command starts it. `earful serve` logs which
build it chose and why.

The release notes also show how to check the build provenance with `gh attestation verify` (gh 2.49 or newer), which
prints nothing and exits 0 when the file is verified.

**With Nix** (the way on NixOS): `nix profile add github:dafrick/herdr-voice/earful-v<version>#earful` installs a
release (`nix profile install` on older Nix), built for the CPU baseline, with no GPU support: it always runs on the
CPU, and with `backend = "gpu"` it says so when it starts. There is no binary
cache, so it builds from source, which takes a few minutes. Leave out `/earful-v<version>` to build `main` instead. For one run without
installing: `nix run github:dafrick/herdr-voice/earful-v<version>#earful -- version`.

**From source** (a clone of this repo, the dev shell): `nix develop -c cargo build --release -p earful -p
earful-transcribe`. The binaries are `target/release/earful` and, next to it, its speech engine `earful-transcribe`,
which it needs to transcribe.

## Models

Earful transcribes with OpenAI's Whisper models, run by transcribe.cpp on your machine. No model comes with Earful;
the first one is downloaded once, over HTTPS, from the official whisper.cpp files on Hugging Face, and checked
against a SHA-256 that is built into Earful.

| Model | Size | Notes |
|---|---|---|
| `tiny`, `tiny.en` | 78 MB | Fastest, least accurate. |
| `base`, `base.en` | 148 MB | The default. |
| `small`, `small.en` | 488 MB | A good step up in accuracy. |
| `medium`, `medium.en` | 1.5 GB | More accurate, slow. |
| `large-v3-turbo` | 1.6 GB | Most accurate, above all beyond English, and the slowest: on a 4-core laptop CPU it takes several times as long as you spoke. Multilingual only. Always runs on the CPU. |

`.en` models know English only and are a little better at it. A small voice activity model (Silero, 0.9 MB) comes with
the first download; it finds where speech is. Installing a model also selects it.

```sh
earful models list                         # what is installed and selected
earful models install base --dry-run       # the URL, checksum, size and path; downloads nothing
earful models install base --wait          # download, check and select it
```

Models are in `$XDG_DATA_HOME/earful/models/` (usually `~/.local/share/earful/models/`). Delete one with
`earful models remove ID`.

## Try it

```sh
earful models install base --wait
earful start --sink clipboard     # records from the default microphone; prints an id once it records
# speak
earful finish                     # transcribes; the text is on the clipboard
earful last                       # the text again
earful service stop               # optional; Earful exits on its own after 10 minutes idle
```

`--sink clipboard` puts the text on the clipboard, `--sink return` hands it back to the client that asked,
and `herdr-terminal` types it into a herdr-app terminal (`--terminal ID`). Nothing is ever submitted with Enter.
Text Earful copies is cleared after 5 minutes if nothing else was copied since (`earful config set
clipboard_clear_s=0` keeps it).
Without a model, `earful start` fails with `error_model`, and without a working microphone with `error_mic` or
`error_no_mic`; each tells you what to run next.

## Commands

`earful help` lists every command, and `earful <command> --help` shows its flags and examples. A few to start with:

```sh
earful                                       # is the service running, and what to run next
earful config get                            # the settings
earful devices list                          # the microphones, for `earful config set device="NAME"`
earful config set language=de limit_s=120    # change settings; values are TOML or plain text
earful config set 'rules=[{from = "cloud code", to = "Claude Code"}]' --dry-run
```

`earful` never prompts. In a terminal it prints text; otherwise TOON; with `--json`, JSON, the stable format for
scripts. A failure prints `{error: {code, message, hint}}` on stdout and one line on stderr, and exits 1 (2 for a
usage error). Scripts can branch on `code`: the protocol's codes, such as `busy` and `model_not_found`, are in
[the schema](schema/earful.openrpc.json); the CLI's own, such as `no_runtime_dir` and `start_failed`, are in
[`crates/earful/src/cli.rs`](crates/earful/src/cli.rs).

## Files

The service starts when a client needs it and exits after `idle_exit_s` (default 600) without a dictation. Its
files are in `$XDG_RUNTIME_DIR/earful/` (0700): `connection.json` (`{url, token, pid}`) and, after a dictation with
text, `last.json`, which stays until logout or `result.clear`. Settings are in `$XDG_CONFIG_HOME/earful/config.toml`,
which Earful writes; change it with `earful config set`. An invalid file stops the service from starting, with a
message naming the setting.

The models are not part of Earful's release: the Whisper models (MIT, from OpenAI) and the Silero VAD model (MIT)
come with their own licences from where they are downloaded. What the release binaries contain besides Earful, and
their licences, is in [`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES), which each tarball carries.

## For client authors

The protocol is JSON-RPC 2.0 over a local WebSocket, described by its schema,
[`schema/earful.openrpc.json`](schema/earful.openrpc.json), which records the protocol version. TypeScript clients
can use `@earful/client` in [`clients/ts/`](clients/ts/): typed calls and events generated from that schema.

To connect: run `earful service connect --json`, which starts the service if needed and checks that the service
holds its lock (a `connection.json` read by hand is trustworthy only while `earful.lock` is held). Open the
WebSocket at `url` with no `Origin` header (a browser page needs its origin in `clients.allowed_origins`), and send
`hello` with the `token` as the first message, at most 4 KiB, within 500 ms of connecting. Anything else closes the
connection; a client that is closed before its `hello` is answered can connect again. Messages are limited to 1 MiB,
and a client
that has not read a whole message 10 s after the service started sending it is disconnected, so keep reading events
while you are subscribed. Subscribe with
`events.subscribe`; `event.state` comes within 250 ms of a change and never while nothing changes. When the service
exits it closes the connection; fetch `url` and `token` again before reconnecting, as both change at every start.

Every client with the token is trusted alike: it can start dictations, read and insert any kept result
(`result.last`, `result.deliver`) and change settings. An origin in `clients.allowed_origins` is trusted the same
way, as a page from it may be given the token, so only the config file sets it (`earful config set` writes the
file) and the service reads it when it starts; `config.set` refuses it. The `return` sink's text (`event.result`,
`result.last`) is one line without control characters, but not fully sanitised: remove bidirectional controls
before you type or show it, as the `herdr-terminal` sink does.

## Privacy

Audio never leaves your machine and is never stored: it is transcribed in memory and dropped. Earful listens only
on `127.0.0.1`, and a client needs the token in `connection.json` (0600, in a 0700 folder only you can open). The
last result's text is kept in `last.json` until you log out or clear it (`result.clear`). Text leaves your machine
only if you turn on a remote cleanup provider yourself; none is built yet.

**The speech engine runs in a sandbox.** Whisper runs in a separate process, `earful-transcribe`, which gets the
audio and the checked model file from the service and nothing else. It cannot reach the network, start programs,
signal other processes or write files (the GPU build only its shader cache), and, where the kernel has Landlock
(`earful version --json` shows `reads` in each build's `sandbox.confined`), it cannot read anything but your models
folder and, on the GPU, what the driver needs. Without Landlock, Earful still runs the catalogue's models on the
CPU, with no network and no file it can write, but the engine could read your files; it logs a warning, and it does
not use the GPU. If the engine crashes or hangs, you lose only that dictation (on the GPU, Earful transcribes it
again on the CPU, sets `backend = "cpu"` and says so). The service itself cannot be read through `/proc` by your
other programs. `earful version --json` lists, under `worker`, each engine build this install has and the sandbox
it gets; it fails with `broken_install` when a build is missing, changed or not of this version (reinstall
Earful), and with `worker_unavailable` when this system lacks what the engine needs, such as seccomp.

The only network use is downloading models, once, over HTTPS from Hugging Face (`huggingface.co` and its CDN; no
other host, also after a redirect).

**Proxies.** Earful uses the HTTP CONNECT proxy its environment names, in this order: `ALL_PROXY`, `HTTPS_PROXY`,
then `HTTP_PROXY` (each before its lowercase form), except for hosts in `NO_PROXY`. Unlike curl, it also uses
`HTTP_PROXY` for HTTPS when the other two are unset. A SOCKS proxy is skipped, and when only SOCKS proxies are set
the download fails and says so; Earful never quietly connects directly instead. Set these where the service starts,
as it reads its own environment. The proxy sees the host, not the files, since TLS runs through it. The service
logs the proxy's host and port (never a user name or password) on stderr.

## More

- How Earful fits with its UIs: [`docs/architecture.md`](../../docs/architecture.md).
- The whole project: the [root README](../../README.md).
