# Spec Delta

## Purpose

How the herdr-voice mod updates the Earful it installed without interrupting dictation. How Earful migrates its
files is in `earful/file-migration`.

## ADDED Requirements

### Requirement: Mod updates its Earful
The system SHALL, when the mod's lock file names a newer Earful than the one it installed, download and verify
that release in the background, make it current, and ask the running service to exit when idle. It SHALL keep the
previous version until the new one has started once.

#### Scenario: Update after a mod update
- **GIVEN** the mod was updated and its lock file names Earful 0.2.0 while 0.1.0 is installed
- **WHEN** herdr-app starts
- **THEN** 0.2.0 is downloaded, verified and made current, and the next dictation runs on 0.2.0

#### Scenario: New version fails to start
- **GIVEN** 0.2.0 was made current
- **WHEN** `earful version --json` fails for it
- **THEN** 0.1.0 is made current again and the popup says the update failed

### Requirement: No dictation is interrupted
The system SHALL let a running service finish every active and queued session before it exits for an update.

#### Scenario: Update while recording
- **GIVEN** a dictation is recording
- **WHEN** the update asks the service to exit when idle
- **THEN** the dictation finishes and is delivered, and the service exits afterwards

### Requirement: Too-old PATH install
The system SHALL NOT replace an Earful it did not install. When that one's protocol is too old, setup SHALL say so
and offer to use the mod's own copy.

#### Scenario: Old Nix install
- **GIVEN** `earful` 0.1.0 from Nix is on PATH and the mod needs protocol features from 0.2.0
- **THEN** setup says "Earful on your PATH is too old" and offers "Use the bundled copy"

### Requirement: Protocol mismatch
The system SHALL resolve a `hello` that fails with `protocol_too_old` or `protocol_too_new` by upgrading, not by
falling back to an older protocol. When its own pinned Earful fits, it SHALL stop the running service once idle and
start its own; when the service is newer than the mod, it SHALL tell the person to update herdr-voice.

#### Scenario: Running service is too old
- **GIVEN** a service with protocol 1.2 is running and the mod's pinned Earful speaks 2.0
- **WHEN** the mod connects and gets `protocol_too_old`
- **THEN** it stops the service once idle, starts its own copy and connects again

#### Scenario: Running service is too new
- **GIVEN** a service from Nix speaks protocol 3.0 and the mod speaks 2.x
- **WHEN** the mod connects and gets `protocol_too_new`
- **THEN** the popup says "Earful is newer than herdr-voice" and offers "Update herdr-voice"
