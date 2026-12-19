# Spec Delta

## Purpose

Who can read text Earful puts on the clipboard, and for how long.

## ADDED Requirements

### Requirement: Only helpers that honour the history hint
The system SHALL put text on the clipboard only through arboard with the history hint, or through `wl-copy` with
`--sensitive` where supported, and SHALL NOT use `xclip` or `xsel`. Text from `result.copy` SHALL be sanitised like
any other delivered text.

#### Scenario: arboard fails on X11
- **GIVEN** an X11 session where arboard cannot set the clipboard and `xclip` is installed
- **WHEN** text is delivered to the clipboard
- **THEN** `xclip` is not run and the delivery reports `clipboard_unavailable`

#### Scenario: Copying the last result again
- **GIVEN** a last result whose text contains an ESC character
- **WHEN** `result.copy` runs
- **THEN** the clipboard text has no ESC character

### Requirement: Clipboard text stays on this machine
The system SHALL put text only on a local X display (`:N`, `unix:N` or a socket path) and SHALL treat any other
`DISPLAY` as having no X11 clipboard. A service started by the CLI SHALL NOT inherit `WAYLAND_SOCKET`.

#### Scenario: A remote DISPLAY
- **GIVEN** `DISPLAY=otherhost:0` and no Wayland
- **WHEN** text is delivered to the clipboard
- **THEN** nothing connects to `otherhost`, and the delivery reports `clipboard_unavailable`

### Requirement: Clipboard text is cleared after a while
The system SHALL clear text it put on the clipboard after `clipboard_clear_s` seconds (default 60; 0 keeps it),
only while it still owns the clipboard, on X11 and through `wl-copy`.

#### Scenario: Nobody copied since
- **GIVEN** dictated text on the X11 clipboard and `clipboard_clear_s` of 60
- **WHEN** 60 s pass and no other app copied anything
- **THEN** the clipboard no longer holds the text

#### Scenario: The person copied something since
- **GIVEN** dictated text on the clipboard, then the person copies a link
- **WHEN** the delay passes
- **THEN** the clipboard still holds the link
