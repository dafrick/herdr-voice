# Spec Delta

## Purpose

What the local server accepts from a connection before it has proved the token, and how the CLI tells a real
service from a stale or impostor one.

## ADDED Requirements

### Requirement: The first message is small and typed
The service SHALL close a connection whose first message is over 4 KiB without parsing it, and SHALL parse the
first message only into the shape of a `hello` request, refusing anything else, including a token over 64
characters.

#### Scenario: A large first message
- **GIVEN** a connection that completed the WebSocket handshake
- **WHEN** its first message is 5 KiB of JSON
- **THEN** the service closes it with "message too large" and does not reply

#### Scenario: Unknown fields in hello
- **WHEN** the first message is a `hello` with an extra top-level field
- **THEN** the service closes the connection without a reply

### Requirement: Idle connections cannot lock out clients
When every pending slot is taken, the service SHALL close the oldest pending connection to make room for the new
one, and a connection SHALL send `hello` within 500 ms of connecting.

#### Scenario: Sixteen idle sockets
- **GIVEN** 16 connections that never send anything
- **WHEN** a client connects and sends a valid `hello`
- **THEN** the client is accepted, and the oldest idle connection is closed

### Requirement: The CLI does not trust a stale connection file
Before it uses `connection.json`, the CLI SHALL check that a service holds the lock file; when none does, it SHALL
remove the connection file and start a service.

#### Scenario: The service was killed
- **GIVEN** a `connection.json` left by a service that was killed, and another program listening on its port
- **WHEN** the CLI runs a command that needs the service
- **THEN** it starts a new service and does not send `hello` to the other program
