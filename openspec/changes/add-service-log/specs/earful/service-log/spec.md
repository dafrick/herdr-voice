# Spec Delta

## ADDED Requirements

### Requirement: The service keeps a log file
The service SHALL write every line it logs to `earful.log` in `$XDG_STATE_HOME/earful/` (`$HOME/.local/state/earful/`
when `XDG_STATE_HOME` is unset or not absolute), with the UTC time in front, and also to its stderr, however it was
started. The folder SHALL be 0700 and the file 0600, both owned by the person. `earful version --json` SHALL name
the file as `log`.

#### Scenario: Started by a client
- **WHEN** `earful service connect` starts the service and the service later stops
- **THEN** `earful.log` holds the line saying where the service listened and the line saying it stopped, each with
  the time in front, and only the person can read it

### Requirement: The log stays small
A line that would take `earful.log` past 1 MiB SHALL first move the file to `earful.log.1`, replacing the older one.
When the file cannot be opened, the service SHALL say so on stderr and run without it.

#### Scenario: The log grows
- **WHEN** a line would take `earful.log` past 1 MiB
- **THEN** the file becomes `earful.log.1`, the line starts a new `earful.log`, and the two together stay under 2 MiB

### Requirement: The log holds nothing private
No line in the log SHALL hold dictated text (raw, replaced or kept), the connection token or audio. A panic SHALL be
written to the file only with where it happened.

#### Scenario: After dictations
- **GIVEN** dictations delivered to the clipboard and kept for `return`, with a replacement rule
- **WHEN** the person reads the log
- **THEN** it holds none of the dictated words, before or after replacement, and not the token
