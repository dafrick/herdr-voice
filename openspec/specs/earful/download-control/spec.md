# earful/download-control Specification

## Purpose
Model downloads end when the person or the service asks, or when they stop making progress.

## Requirements

### Requirement: Cancel and stop interrupt a blocked download
`models.cancel` and stopping the service SHALL end a download within a second, even while it waits for data, a
connection or a name lookup, and an install that ends in any way, a panic included, SHALL leave no model marked as
downloading and no partial file. An install that ends without reporting `done` or `cancelled` SHALL report
`failed`, or `installed` when it had already committed.

#### Scenario: The server stops sending
- **GIVEN** a download whose server sent part of the file and then nothing
- **WHEN** the client calls `models.cancel`
- **THEN** the download ends as cancelled within a second

#### Scenario: The connection is still being set up
- **GIVEN** a download whose connection (a proxy, a name lookup) does not answer
- **WHEN** the client calls `models.cancel`
- **THEN** the download ends as cancelled within a second

#### Scenario: The install thread panics
- **WHEN** an install thread panics
- **THEN** `failed` is reported once, the model reads as not downloading, its partial file is gone, it can be
  installed again, and the service can idle out

### Requirement: Stalled downloads end
An attempt that receives less than 64 KiB of the file in 60 s SHALL be ended and retried like a cut transfer, also
while bytes that are not the file keep arriving, and name resolution SHALL time out after 30 s. An attempt SHALL end
once it holds the whole file, and one that brought at least 1 MiB SHALL not count against the retries.

#### Scenario: A server that drips
- **GIVEN** a server that sends one byte every few seconds
- **WHEN** a download runs against it
- **THEN** each attempt ends after 60 s, and the download fails after its retries

#### Scenario: A body whose end never comes
- **GIVEN** a server that sends part of the file and then chunked trailers for ever
- **WHEN** a download runs against it
- **THEN** each attempt is cut after the stall window, and the download fails after its retries

#### Scenario: The whole file, then trailers
- **GIVEN** a server that sends the whole file and then chunked trailers for ever
- **WHEN** a download runs against it
- **THEN** the model is installed without waiting for the response to end

#### Scenario: A link that drops now and then
- **GIVEN** a server that cuts every response after 1.5 MiB
- **WHEN** a download runs against it
- **THEN** it resumes until the file is complete, however many cuts that takes

#### Scenario: A resolver that never answers
- **GIVEN** a name lookup for the model's host that does not return
- **WHEN** a download starts
- **THEN** the attempt ends after 30 s and counts as a failed attempt

### Requirement: Only post-quantum and X25519 key exchange
Downloads SHALL offer only the X25519MLKEM768 and X25519 key-exchange groups.

#### Scenario: The client hello
- **WHEN** a download connects
- **THEN** its TLS client hello lists only X25519MLKEM768 and X25519

#### Scenario: A server without either
- **GIVEN** a server that accepts neither group
- **WHEN** a download connects
- **THEN** it fails at once with "the server doesn't support modern key exchange", without retries
