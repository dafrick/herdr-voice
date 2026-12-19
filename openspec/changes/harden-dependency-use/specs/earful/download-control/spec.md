# Spec Delta

## Purpose

Model downloads end when the person or the service asks, or when they stop making progress.

## ADDED Requirements

### Requirement: Cancel and stop interrupt a blocked download
`models.cancel` and stopping the service SHALL end a download at once, even while it waits for data, and an
install that ends in any way, a panic included, SHALL leave no model marked as downloading. An install that ends
without reporting `done` or `cancelled` SHALL report `failed`.

#### Scenario: The server stops sending
- **GIVEN** a download whose server sent part of the file and then nothing
- **WHEN** the client calls `models.cancel`
- **THEN** the download ends as cancelled within a second

#### Scenario: The install thread panics
- **WHEN** an install thread panics
- **THEN** `failed` is reported once, the model reads as not downloading, it can be installed again, and the
  service can idle out

### Requirement: Stalled downloads end
An attempt that receives less than 64 KiB in 60 s SHALL be ended and retried like a cut transfer, and name
resolution SHALL time out after 30 s.

#### Scenario: A server that drips
- **GIVEN** a server that sends one byte every few seconds
- **WHEN** a download runs against it
- **THEN** each attempt ends after 60 s, and the download fails after its retries

#### Scenario: A resolver that never answers
- **GIVEN** a name lookup for the model's host that does not return
- **WHEN** a download starts
- **THEN** the attempt ends after 30 s and counts as a failed attempt

### Requirement: Only post-quantum and X25519 key exchange
Downloads SHALL offer only the X25519MLKEM768 and X25519 key-exchange groups.

#### Scenario: The client hello
- **WHEN** a download connects
- **THEN** its TLS client hello lists only X25519MLKEM768 and X25519
