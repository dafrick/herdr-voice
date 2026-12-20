# earful/display-safe-text Specification

## Purpose
Names that come from devices and clients reach terminals without control characters.

## Requirements

### Requirement: Device and client names are cleaned
The system SHALL remove control characters, line and paragraph separators, and bidirectional-control characters
from audio device names and from the client name and version given in `hello`, before it stores, sends or prints
them. It SHALL then cut device names to 200 characters (the `device` setting's limit) and client names and
versions to 64 characters; it SHALL NOT refuse a device or a client for a long name.

#### Scenario: A device name with an escape sequence
- **GIVEN** a microphone whose name contains `ESC [ 2 J`
- **WHEN** `earful devices list` runs
- **THEN** the printed name has no ESC character

#### Scenario: A client name with control characters
- **GIVEN** a client whose `hello` names it with a newline, an ESC and 100 characters in all
- **WHEN** another client reads the state of its dictation
- **THEN** the owner name has neither, and is 64 characters long

### Requirement: The CLI cleans what it prints
The CLI SHALL remove the same characters from the strings it gets from the service and prints as text (`owner`,
`target_label`, `detail` and error messages), since it may be talking to an older or an impostor service.

#### Scenario: A service string in the CLI's text output
- **GIVEN** a service whose state gives an `owner` and a `detail` containing ESC and BEL
- **WHEN** the CLI prints the status as text
- **THEN** the output has no ESC or BEL character
