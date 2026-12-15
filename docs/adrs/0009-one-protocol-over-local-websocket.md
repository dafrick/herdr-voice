# 0009. Offer one protocol over a local WebSocket and a CLI

- Status: Accepted
- Date: 2026-12-14
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: `cli-check`, `schema-check`, `test`, review

## Summary

In the context of clients as different as the CLI, a herdr-app mod, browser-based UIs and native apps, on Linux,
macOS and Windows, facing a mod and browsers that cannot open Unix sockets, we decided to offer one JSON-RPC
protocol over a WebSocket on the loopback address, guarded by a token that changes at every start, plus a CLI that
mirrors it, and not a Unix socket with state files, to achieve live events for every client on every OS through
one transport, accepting a local port that needs its own access control.

## Context

Earful's clients will be the `earful` CLI, the herdr-voice mod, UIs that run in a browser (such as T3 Code's web
page) and perhaps native apps later. There is no native client yet.

- The herdr-app mod can open TCP connections and WebSockets (`ws://` and `wss://`) but not Unix sockets
  (herdr-app#928, #1572). Its `exec` returns only when the program exits, and it must not poll on a timer.
- A page in a browser can open a WebSocket but not a socket, and cannot set headers on it.
- Earful must run on Linux first, then macOS and Windows, where Unix sockets and file permissions differ.

All clients belong to the same person on the same machine. A port on `127.0.0.1` is not reachable from the
network, but other users on the machine and web pages in the person's browser can reach it, so it needs access
control of its own.

## Options considered

1. **Unix socket, CLI and state files**: file permissions do the access control, but the mod follows live state
   only by watching files, browsers cannot connect, and Windows needs a different transport.
2. **Unix socket for native clients plus a local WebSocket**: covers every client, but two transports to keep in
   step, one of them for clients that do not exist yet.
3. **A local WebSocket and a CLI**: one transport for every client on every OS; needs a token and origin checks.
4. **Local HTTP requests**: familiar, but pushes no events without long polling.

## Decision

- Earful MUST offer one protocol, JSON-RPC 2.0, over a WebSocket: one message per text frame, with a size limit.
- The service MUST listen only on `127.0.0.1`, on a port the OS picks at each start, and on no other address.
- It MUST write `connection.json` (`{url, token, pid}`) into its runtime folder once it is listening, and remove it
  when it stops. The folder and file MUST be readable only by the person. The file holds how to connect, never
  session state or text.
- The token MUST be 256 random bits from the OS, new at each start. A connection's first message MUST be `hello`
  with the token; the service MUST close a connection whose first message is anything else or whose token is
  wrong.
- The service MUST refuse a handshake whose `Host` is not its loopback address and port, and one that carries an
  `Origin` the person has not allowed in the config. Clients that are not browsers send no `Origin`.
- The WebSocket MUST NOT use TLS. Loopback traffic never leaves the machine, and a certificate clients accept
  would need a local certificate authority in every OS trust store (the mod checks certificates against the
  system's roots and cannot pin one), whose key would put every HTTPS site at risk. The token, the loopback address
  and the origin check protect the connection.
- The CLI, `earful <noun> <verb> [--json]`, MUST map one to one onto the methods and MUST be a client of the same
  WebSocket. A CLI command MUST give the connection details, starting the service when needed, to clients that
  cannot read the runtime folder, such as the mod.
- Live information MUST be sent as events to subscribed connections. Earful MUST NOT publish state through files.
- Being connected MUST NOT keep the service running (ADR 0007). When the service exits it closes its connections,
  and clients reconnect when they next need it.
- Another transport (a Unix socket or a named pipe) MAY be added later, when a client needs it, carrying the same
  protocol.

## Consequences

- One transport and one access rule on every OS; the mod, browser UIs and the CLI connect the same way.
- No files to watch: a client sees a crash at once, as a closed connection.
- The port is reachable by other users and web pages, so the token, `Host` and `Origin` checks are security
  boundaries and must have tests.
- Any program running as the person can read the token and connect, as it could with a socket only they can open.
- A client that is not connected does not see sessions other clients start; it sees them when it next connects.
- A browser UI must be allowed by the person, by adding its origin to the config.
- If herdr-app lets mods open Unix sockets, a socket transport can be added without changing the protocol.

## Links

- The WebSocket protocol (RFC 6455): https://www.rfc-editor.org/rfc/rfc6455
- JSON-RPC 2.0: https://www.jsonrpc.org/specification
- herdr-app#928 (`ws+unix://`), herdr-app#1572 (Unix sockets for mods): https://github.com/herdrdev/herdr-app/issues
- ADR 0005, ADR 0007, ADR 0010, `docs/architecture.md` §4.
