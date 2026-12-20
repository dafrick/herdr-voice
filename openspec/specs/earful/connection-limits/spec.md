# earful/connection-limits Specification

## Purpose
What the local server accepts from a connection before it has proved the token, and how the CLI tells a real
service from a stale or impostor one.

## Requirements

### Requirement: The first message is small and typed
The service SHALL close a connection whose first message is over 4 KiB without parsing it, and SHALL parse the
first message only into the shape of a `hello` request, refusing anything else, including a token over 64
characters. A well-formed `hello` with the right token and a protocol version the service does not support SHALL
still get the version error reply before the connection closes.

#### Scenario: A large first message
- **GIVEN** a connection that completed the WebSocket handshake
- **WHEN** its first message is 5 KiB of JSON
- **THEN** the service closes it with "message too large" and does not reply

#### Scenario: Unknown fields in hello
- **WHEN** the first message is a `hello` with an extra top-level field
- **THEN** the service closes the connection without a reply

#### Scenario: A client from a later protocol
- **WHEN** the first message is a `hello` with the right token and protocol `99.0`
- **THEN** the service replies with the unsupported-version error, then closes the connection

### Requirement: Idle connections cannot lock out clients
When every pending slot is taken, the service SHALL close the oldest pending connection to make room for the new
one. The service SHALL close a connection that has not completed the WebSocket handshake and `hello` within 500 ms
of accepting it.

#### Scenario: Sixteen idle sockets
- **GIVEN** 16 connections that never send anything
- **WHEN** a client connects and sends a valid `hello`
- **THEN** the client is accepted, and the oldest idle connection is closed

#### Scenario: A slow but honest client
- **WHEN** a client completes the handshake and sends a valid `hello` 100 ms later
- **THEN** it is accepted

#### Scenario: A client that never sends hello
- **WHEN** a connection completes the handshake and sends nothing
- **THEN** the service closes it between 500 ms and 2 s after accepting it

### Requirement: The CLI does not trust a stale connection file
Before it uses `connection.json`, the CLI SHALL check that a service holds the lock file, without creating the lock
file and without keeping a lock. When no service holds it, the CLI SHALL remove the connection file and treat it
as no service running.

#### Scenario: The service was killed
- **GIVEN** a `connection.json` left by a service that was killed, and another program listening on its port
- **WHEN** the CLI runs a command that needs the service
- **THEN** it does not send `hello` to the other program, removes the connection file, and starts a new service

#### Scenario: Asking for the status after a clean stop
- **GIVEN** no service and no lock file
- **WHEN** the CLI asks whether a service runs
- **THEN** it reports none, and no lock file has been created
