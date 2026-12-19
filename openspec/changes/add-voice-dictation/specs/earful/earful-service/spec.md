# Spec Delta

## Purpose

Defines Earful as a service any app can use: how it starts and stops, how clients reach it (a local
WebSocket and the CLI), the versioned contract, and that it works without herdr installed.

## ADDED Requirements

### Requirement: Started on demand, one per user
The system SHALL run as at most one background process per user. A client that finds no running service SHALL be
able to start it, and the service SHALL accept requests within 2 seconds of being started. A second start SHALL
find the running instance and exit.

#### Scenario: First request
- **GIVEN** Earful is installed and not running
- **WHEN** a client runs `earful service connect --json`
- **THEN** the service is started, the command prints its address and token, and one service process is running

#### Scenario: Two starts at once
- **WHEN** two clients start the service at the same moment
- **THEN** exactly one service process keeps running and both clients reach it

### Requirement: Exits when idle
The system SHALL exit after a configurable idle time (default 10 minutes) with no active dictation, releasing the
models from memory. Connected clients SHALL NOT keep it running; it closes their connections when it exits.

#### Scenario: Idle exit
- **GIVEN** a client is connected and no dictation has run for 10 minutes
- **THEN** the client's connection is closed, the service process has exited and the runtime folder holds no
  connection file

### Requirement: Local WebSocket interface
The system SHALL accept JSON-RPC 2.0 messages, one per text frame, on a WebSocket on `127.0.0.1` at a port the OS
picks, and SHALL NOT listen on any other address. The first message on a connection SHALL be `hello`, which returns
the service version, the protocol version and the available features and sinks. A message larger than 1 MiB SHALL
close the connection.

#### Scenario: Message too large
- **WHEN** a client sends a text frame larger than 1 MiB
- **THEN** the service closes the connection and keeps serving other clients

#### Scenario: Handshake
- **WHEN** a client sends `hello` with the token, asking for protocol 1.0
- **THEN** the reply holds the service version, protocol version `1.0.0` and the list of features and sinks

#### Scenario: Client needs a newer protocol
- **WHEN** a client sends `hello` with a protocol newer than the service supports
- **THEN** the reply is error `protocol_too_old` with the supported protocol

#### Scenario: Client for an older major version
- **GIVEN** the service speaks protocol 2.0.0
- **WHEN** a client sends `hello` asking for protocol 1.3
- **THEN** the reply is error `protocol_too_new` naming 2.0.0 and 1.3

### Requirement: Clients that do not read
The system SHALL disconnect a client that has not read the whole of a message 10 s after the service began sending
it, so no client can make the service hold messages for it without limit.

#### Scenario: Client that never reads
- **GIVEN** a client subscribed to events and stopped reading
- **WHEN** a message to it is not fully read 10 s after its send began
- **THEN** the service drops that connection and what it buffered for it, and keeps serving other clients

#### Scenario: How a connection ended
- **GIVEN** a client subscribed to events
- **WHEN** its connection ends for any reason but the service stopping: the client closed it, went away, read too
  slowly, or sent what the protocol does not allow
- **THEN** the service writes one line on stderr naming the connection, its client and which of these it was

### Requirement: Access to the WebSocket
The system SHALL write its address and a token that changes at every start to a connection file in the runtime
folder that only the user can read. A connection whose first message is not a `hello` with that token SHALL be
closed. The service SHALL refuse a handshake whose `Host` is not its own loopback address, or whose `Origin` is not
allowed in the config.

#### Scenario: No token
- **WHEN** a program connects to the port and sends `dictation.start` without a `hello`
- **THEN** the connection is closed and no dictation starts

#### Scenario: Wrong token
- **WHEN** a client sends `hello` with a token from an earlier start
- **THEN** the connection is closed

#### Scenario: Other user
- **GIVEN** the service belongs to user A
- **WHEN** user B tries to read its connection file
- **THEN** reading is refused by file permissions, so user B has no token

#### Scenario: Web page not allowed
- **GIVEN** the config allows no origins
- **WHEN** a page from `https://example.com` opens a WebSocket to the port
- **THEN** the handshake is refused

#### Scenario: Connection details for a client
- **WHEN** a client runs `earful service connect --json`
- **THEN** it prints the WebSocket address and the token, starting the service first if it is not running

### Requirement: Events for subscribers
The system SHALL let a connected client subscribe to state, level, result, model-download and device-test events
and SHALL push them on that connection as they happen. Result events SHALL carry text only to the connection that
started the dictation or asked for it, and device-test events go only to the connection that started the test.

#### Scenario: Live state
- **GIVEN** a client subscribed to state events
- **WHEN** a dictation moves to `transcribing`
- **THEN** the client receives a state event within 250 ms

### Requirement: CLI mirrors the protocol
The system SHALL provide an `earful` command whose subcommands map one to one onto the protocol methods, print JSON
with `--json`, start the service only for commands that need it, and return within about one second, except that
`earful start` may wait up to 15 seconds for the microphone (see "CLI start waits for the microphone"). Commands that
only read (bare `earful`, `status`, `version`, `--help`) SHALL NOT start the service.

#### Scenario: Start from the CLI
- **WHEN** a client runs `earful start --sink herdr-terminal --terminal t3 --json`
- **THEN** a dictation starts and, once it records, the command prints its id and `state` `recording` and returns

#### Scenario: List devices from the CLI
- **WHEN** a client runs `earful devices list --json`
- **THEN** it prints each input device's name, which one is the default, and the total

#### Scenario: Version without service
- **GIVEN** the service is not running
- **WHEN** a client runs `earful version --json`
- **THEN** it prints the version and protocol and no service is started

#### Scenario: Status without service
- **GIVEN** the service is not running
- **WHEN** a client runs `earful status --json`
- **THEN** it reports that the service is not running and no service is started

### Requirement: CLI start waits for the microphone
`earful start` SHALL return only once the dictation records or has ended, waiting at most 15 seconds for the
microphone. When the dictation ends before it records (such as `error_mic`, with the device's name, or
`error_no_mic`), it SHALL print that outcome as its error code, with the outcome's detail when there is one, and exit
1. When the microphone is still opening after 15 seconds, it SHALL exit 0 with `state` `starting`, and the dictation
SHALL go on and record once the microphone opens.

#### Scenario: Start without a working microphone
- **GIVEN** the input device cannot be opened
- **WHEN** a client runs `earful start --json`
- **THEN** the command prints the error code `error_mic` with the device's name and a hint to run
  `earful devices list`, and exits 1

#### Scenario: Microphone that sends no audio
- **GIVEN** the input device opens but sends no audio
- **WHEN** a client runs `earful start --json`
- **THEN** the command prints the error code `error_mic`, with the device's name and that it sent no audio, and exits 1

#### Scenario: Microphone slower than the wait
- **GIVEN** the input device takes 16 seconds to open
- **WHEN** a client runs `earful start --json`
- **THEN** after 15 seconds the command prints `state` `starting` and exits 0, the dictation records once the device
  opens, and `earful finish` ends it as usual

### Requirement: Stopping the service
The system SHALL provide `earful service stop`, which stops the service once active and queued sessions finish, and
with `--now` cancels them and stops at once. A stopped service SHALL close its connections and leave no process,
connection file or lock behind.

#### Scenario: Stop while idle
- **GIVEN** the service is running with no session
- **WHEN** a client runs `earful service stop`
- **THEN** the service process exits and the runtime folder holds no connection file or lock

#### Scenario: Stop during a dictation
- **GIVEN** a dictation is recording
- **WHEN** a client runs `earful service stop`
- **THEN** the dictation finishes and is delivered before the service exits

### Requirement: No state files
The system SHALL send live state only as events to connected clients and SHALL NOT publish session state, levels or
progress through files.

#### Scenario: Recording
- **WHEN** a dictation is recording
- **THEN** the runtime folder holds only the connection file, the lock and, after a dictation, the last result

### Requirement: Versioned contract
The system SHALL publish its protocol as a machine-readable schema with a semantic version. Within a major version,
methods, fields, events and outcome codes SHALL only be added, never renamed, removed or given a new meaning. The
service SHALL speak only its own major version.

#### Scenario: New feature in a minor version
- **WHEN** a later version adds the `dictation.pause` method
- **THEN** the protocol version moves from 1.0.0 to 1.1.0 and clients written for 1.0 keep working unchanged

### Requirement: Works without herdr
The system SHALL install and run on its own, with no herdr software present, and SHALL offer every sink except
`herdr-terminal` in that case.

#### Scenario: Standalone install
- **GIVEN** a machine without herdr-app or herdr-core
- **WHEN** a client starts a dictation with sink `clipboard`
- **THEN** the transcript ends up on the clipboard

### Requirement: Test mode
A build with the `test-mode` feature SHALL take audio from a WAV file or silence and SHALL return scripted
transcription results (text, no speech or an error, each after a scripted delay), with every other part of the
service unchanged. Release builds SHALL NOT include the feature.

#### Scenario: Scripted dictation
- **GIVEN** a test-mode service whose script returns "hello world" after 500 ms
- **WHEN** a client starts and finishes a dictation with sink `clipboard`
- **THEN** the clipboard holds "hello world" and the outcome is `copied`

#### Scenario: Release build
- **WHEN** a release build is started with a test script
- **THEN** it refuses the script and exits with a usage error
