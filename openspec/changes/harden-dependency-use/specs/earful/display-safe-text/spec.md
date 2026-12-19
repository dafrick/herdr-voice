# Spec Delta

## Purpose

Names that come from devices and clients reach terminals without control characters.

## ADDED Requirements

### Requirement: Device and client names are cleaned
The system SHALL remove control and bidirectional-override characters from audio device names and from the client
name and version given in `hello`, and SHALL cap their length, before it stores, sends or prints them. The CLI
SHALL clean the strings from the service that it prints as text.

#### Scenario: A device name with an escape sequence
- **GIVEN** a microphone whose name contains `ESC [ 2 J`
- **WHEN** `earful devices list` runs
- **THEN** the printed name has no ESC character

#### Scenario: A client name with control characters
- **GIVEN** a client whose `hello` names it with a newline and an ESC
- **WHEN** another client reads the state of its dictation
- **THEN** the owner name has neither
