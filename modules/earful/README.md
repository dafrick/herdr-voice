# Earful

Earful is a local dictation service with no UI of its own. It records from your microphone, transcribes on your
machine with Whisper, and delivers the text where the client asks: a herdr terminal, the clipboard, or the client
itself. Any app can use it through its local WebSocket protocol or its `earful` command.

Status: in development. The service shell runs (start on demand, connection, events, stop, idle exit); recording,
transcription and delivery are not built yet and answer "not implemented". The plan is in
[`openspec/changes/add-voice-dictation/`](../../openspec/changes/add-voice-dictation/).

## What it is for

- Dictating into herdr-app through the [herdr-voice mod](../herdr-voice/README.md), its first UI.
- Dictating from any other tool that speaks its protocol or runs its CLI.

## Commands

`earful` never prompts. In a terminal it prints text; otherwise TOON; with `--json`, JSON (the stable format for
scripts). Text and TOON end with suggested next commands.

| Command | What it does |
|---|---|
| `earful` | Home view: whether the service runs, and what to run next. Never starts it. |
| `earful status [--json]` | `{running, pid, service_version, protocol, state}`, or `{running: false}`. Never starts it. |
| `earful version [--json]` | `{version, protocol}`. Never starts the service. |
| `earful service connect [--json]` | `{url, token}` for a WebSocket client, starting the service if none runs. |
| `earful service stop [--now] [--json]` | Stop once active dictations finish; `--now` cancels them first. Succeeds when none runs. |
| `earful serve [--detach]` | Run the service in the foreground. Clients start it themselves, with `--detach` (no controlling terminal); a second one exits at once. |

A failure prints `{error: {code, message, hint}}` on stdout in the selected format and one line on stderr.

| Exit code | Meaning |
|---|---|
| 0 | Success. |
| 1 | An error, such as no runtime folder (`no_runtime_dir`), a runtime folder that is not yours or not 0700 (`runtime_dir_unsafe`), a running Earful of another protocol (`protocol_too_old`, `protocol_too_new`) or a service that did not start (`start_failed`). |
| 2 | Usage error, such as an unknown flag. |

The service exits after `idle_exit_s` (default 600) without a dictation, even with clients connected, and closes
their connections. Its files are in `$XDG_RUNTIME_DIR/earful/` (0700): `connection.json` (`{url, token, pid}`,
0600) and `earful.lock`. Settings are in `$XDG_CONFIG_HOME/earful/config.toml`.

## For client authors

The protocol is JSON-RPC 2.0 over a local WebSocket, described by its schema,
[`schema/earful.openrpc.json`](schema/earful.openrpc.json), which records the protocol version. TypeScript clients
can use `@earful/client` in [`clients/ts/`](clients/ts/): typed calls and events generated from that schema.

To connect: run `earful service connect --json` (or read `connection.json`), open the WebSocket at `url` with no
`Origin` header (a browser page needs its origin in `clients.allowed_origins`), and send `hello` with the `token`
as the first message, within 2 s. Anything else closes the connection. Messages are limited to 1 MiB. Subscribe with
`events.subscribe`; `event.state` comes within 250 ms of a change and never while nothing changes. When the service
exits it closes the connection; fetch `url` and `token` again before reconnecting, as both change at every start.

## Privacy

Audio never leaves your machine and is never stored. Text leaves your machine only if you turn on a remote cleanup
provider yourself.

## More

- How Earful fits with its UIs: [`docs/architecture.md`](../../docs/architecture.md).
- The whole project: the [root README](../../README.md).
