# Earful

Earful is a local dictation service with no UI of its own. It records from your microphone, transcribes on your
machine with Whisper, and delivers the text where the client asks: a herdr terminal, the clipboard, or the client
itself. Any app can use it through its local WebSocket protocol or its `earful` command.

Status: pre-release 0.1.0-rc.1, the first release candidate. Install it from the
[GitHub release page](https://github.com/dafrick/herdr-voice/releases) (see Install) and read its
[change log](CHANGELOG.md) first: it lists what is in it and which dependency audits are still open. Expect rough
edges. The service shell, settings, model downloads and dictations (recording, transcription, the replacement rules,
delivery through the sinks and the last result) work. The plan is in
[`openspec/changes/add-voice-dictation/`](../../openspec/changes/add-voice-dictation/).

## What it is for

- Dictating into herdr-app through the [herdr-voice mod](../herdr-voice/README.md), its first UI.
- Dictating from any other tool that speaks its protocol or runs its CLI.

## Install

Earful runs on Linux, x86_64 and aarch64, with glibc 2.35 or newer and ALSA (`libasound.so.2`, which PipeWire and
PulseAudio provide). macOS and Windows follow later. The release tarball is the way to install the pre-release; the Nix and
source builds follow `main`.

**From the release tarball.** Each release on [GitHub](https://github.com/dafrick/herdr-voice/releases) (tags
`earful-v<version>`) has `earful-<version>-linux-<arch>.tar.gz` and `SHA256SUMS`. Put the files in one folder, then:

```sh
sha256sum --check --ignore-missing SHA256SUMS
tar -xzf earful-<version>-linux-<arch>.tar.gz
mkdir -p ~/.local/share/earful-install ~/.local/bin
mv earful-<version>-linux-<arch> ~/.local/share/earful-install/
ln -sf ~/.local/share/earful-install/earful-<version>-linux-<arch>/earful ~/.local/bin/earful
earful version
```

The folder holds the `earful` entry point and a `libexec/` folder with the faster builds (x86-64-v3, Vulkan) it picks
from your CPU and GPU. Keep them together; a symlink to `earful` is fine. `<version>` and `<arch>` (`x86_64` or
`aarch64`, as `uname -m` prints) are the release's own; look them up on the release page.

**With Nix.** `nix profile install github:dafrick/herdr-voice#earful` builds Earful from this repo's source for the
CPU baseline, with no GPU support. It builds from `main`, so it works now, but it is not a pinned release. For one
run without installing: `nix run github:dafrick/herdr-voice#earful -- version`.

**From source** (a clone of this repo, the dev shell): `nix develop -c cargo build --release -p earful`. The binary is
`target/release/earful`. Development builds have no `libexec/`, so they run the one build they are.

## Models

Earful transcribes with OpenAI's Whisper models, run by whisper.cpp on your machine. No model comes with Earful;
the first one is downloaded once, over HTTPS, from the official whisper.cpp files on Hugging Face, and checked
against a SHA-256 that is built into Earful.

| Model | Size | Notes |
|---|---|---|
| `tiny`, `tiny.en` | 78 MB | Fastest, least accurate. |
| `base`, `base.en` | 148 MB | The default. |
| `small`, `small.en` | 488 MB | A good step up in accuracy. |
| `medium`, `medium.en` | 1.5 GB | Most accurate, slowest. |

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
earful start --sink clipboard     # records from the default microphone; prints an id
# speak
earful finish                     # transcribes; the text is on the clipboard
earful last                       # the text again
earful service stop               # optional; Earful exits on its own after 10 minutes idle
```

`--sink clipboard` puts the text on the clipboard, `--sink return` hands it back to the client that asked,
and `herdr-terminal` types it into a herdr-app terminal (`--terminal ID`). Nothing is ever submitted with Enter.
Without a model, `earful start` fails with `error_model` and tells you the command to run.

## Commands

`earful` never prompts. In a terminal it prints text; otherwise TOON; with `--json`, JSON (the stable format for
scripts). Text and TOON end with suggested next commands.

| Command | What it does |
|---|---|
| `earful` | Home view: whether the service runs, and what to run next. Never starts it. |
| `earful start [--sink clipboard\|return\|herdr-terminal] [--terminal ID [--machine NAME]] [--limit S] [--json]` | Start a dictation; prints `{id}` at once. Starts the service. |
| `earful finish [ID] [--json]` | Stop recording (the active dictation without an id); the text is transcribed and delivered. |
| `earful cancel [ID] [--json]` | Discard a dictation while it records or transcribes; nothing is delivered or kept. Once it is delivering it is too late: the text is delivered and kept as usual, and the command says so. |
| `earful last [--json]` | The last result with its text (`DictationResult`), or null. Never starts the service. |
| `earful status [--json]` | `{running, pid, service_version, protocol, state}`, or `{running: false}`. Never starts it. |
| `earful version [--json]` | `{version, protocol}`. Never starts the service. |
| `earful service connect [--json]` | `{url, token}` for a WebSocket client, starting the service if none runs. |
| `earful service stop [--now] [--json]` | Stop once active dictations finish; `--now` cancels them first. Succeeds when none runs. |
| `earful config get [--json]` | The settings (`{model, language, vocabulary, rules, limit_s, device, idle_exit_s, clients}`). |
| `earful config set KEY=VALUE... [--dry-run] [--json]` | Change settings; a value is TOML (`limit_s=120`, `'vocabulary=["PostgreSQL"]'`, `'rules=[{from = "cloud code", to = "Claude Code"}]'`) or plain text (`language=de`). `--dry-run` checks and prints the result without writing or starting the service. Refused while a dictation is active (`busy`). |
| `earful models list [--json]` | `{models: [{id, size_bytes, english_only, installed, selected, companion}], total, installed, needs}`. The voice activity model is listed last as a companion: installed with any model, never selected. |
| `earful models install ID [--wait [--timeout S] \| --dry-run] [--json]` | Download, check and select a model (with the voice activity model the first time). Returns at once; `--wait` waits until it is installed, cancelled or failed, however long that takes, or `--timeout` seconds; `--dry-run` prints the URL, SHA-256, size and path without downloading or starting the service. Safe to repeat. |
| `earful models cancel ID [--json]` | Cancel a download: `{id, cancelled}`, false when none was running or it was already being installed. |
| `earful models remove ID [--dry-run] [--json]` | Delete a model. Refused while it downloads (cancel it first) and for the selected model while a dictation is active. |
| `earful serve [--detach]` | Run the service in the foreground. Clients start it themselves, with `--detach` (no controlling terminal); a second one exits at once. |

A failure prints `{error: {code, message, hint}}` on stdout in the selected format and one line on stderr.

| Exit code | Meaning |
|---|---|
| 0 | Success. |
| 1 | An error, such as no runtime folder (`no_runtime_dir`), a runtime folder that is not yours or not 0700 (`runtime_dir_unsafe`), a running Earful of another protocol (`protocol_too_old`, `protocol_too_new`) or a service that did not start (`start_failed`), a setting that is not valid (`invalid_config`, naming it), an unknown model (`model_not_found`), a dictation in progress (`busy`) or a failed or cancelled download (`install_failed`, `install_cancelled`). |
| 2 | Usage error, such as an unknown flag. |

The service exits after `idle_exit_s` (default 600) without a dictation, even with clients connected, and closes
their connections. Its files are in `$XDG_RUNTIME_DIR/earful/` (0700): `connection.json` (`{url, token, pid}`,
0600), `earful.lock` and, after a dictation with text, `last.json` (0600), which stays until logout or
`result.clear`. Settings are in `$XDG_CONFIG_HOME/earful/config.toml` (0600), which Earful writes; change
it with `earful config set` or `config.set`. An invalid file, or one with a key it may not hold, stops the service
from starting, with a message naming the setting. Models are in `$XDG_DATA_HOME/earful/models/` (`ggml-<id>.bin`, 0644), downloaded only from the
compiled-in catalogue (the official whisper.cpp files on Hugging Face, pinned to one commit) over HTTPS and checked
against their SHA-256. `earful status` lists `needs: ["model"]` while the selected model is not installed.
The models are not part of Earful's release: the Whisper models (MIT, from OpenAI) and the Silero VAD model
(`ggml-silero-v6.2.0.bin`, MIT) come with their own licences from where they are downloaded. What the release
binaries contain besides Earful (whisper.cpp, ggml, the Rust crates, the runtimes linked in) and their licences
are listed in `THIRD-PARTY-NOTICES` in each tarball ([`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES) here).

## For client authors

The protocol is JSON-RPC 2.0 over a local WebSocket, described by its schema,
[`schema/earful.openrpc.json`](schema/earful.openrpc.json), which records the protocol version. TypeScript clients
can use `@earful/client` in [`clients/ts/`](clients/ts/): typed calls and events generated from that schema.

To connect: run `earful service connect --json` (or read `connection.json`), open the WebSocket at `url` with no
`Origin` header (a browser page needs its origin in `clients.allowed_origins`), and send `hello` with the `token`
as the first message, within 2 s. Anything else closes the connection. Messages are limited to 1 MiB, and a client
that has not read a whole message 10 s after the service started sending it is disconnected, so keep reading events
while you are subscribed. Subscribe with
`events.subscribe`; `event.state` comes within 250 ms of a change and never while nothing changes. When the service
exits it closes the connection; fetch `url` and `token` again before reconnecting, as both change at every start.

## Privacy

Audio never leaves your machine and is never stored: it is transcribed in memory and dropped. Earful listens only
on `127.0.0.1`, and a client needs the token in `connection.json` (0600, in a 0700 folder only you can open). The
last result's text is kept in `last.json` until you log out or clear it (`result.clear`). Text leaves your machine
only if you turn on a remote cleanup provider yourself; none is built yet.

The only network use is downloading models, once, over HTTPS from Hugging Face (`huggingface.co` and its CDN; no
other host, also after a redirect). If your network needs a proxy, Earful uses the one your environment names, in
this order: `ALL_PROXY`, `HTTPS_PROXY`, then `HTTP_PROXY` (each before its lowercase form), except for hosts in
`NO_PROXY`. Unlike curl, which uses `HTTP_PROXY` only for plain-HTTP URLs, Earful also uses it for its HTTPS
downloads when the other two are unset. Only HTTP CONNECT proxies (`http://` or `https://`) work. A SOCKS proxy is
skipped in favour of the next variable, and when only SOCKS proxies are set the download fails and says so; Earful
never quietly connects directly instead. Set these where the service starts, as it reads its own environment. The
proxy sees which host Earful connects to, but not the files' paths or contents, since TLS runs through it to
Hugging Face. When a download uses a proxy, the service logs its host and port (never a user name or password) on
stderr, which `earful serve` shows.

## More

- How Earful fits with its UIs: [`docs/architecture.md`](../../docs/architecture.md).
- The whole project: the [root README](../../README.md).
