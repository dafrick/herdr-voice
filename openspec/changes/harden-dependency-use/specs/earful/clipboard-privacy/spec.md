# Spec Delta

## Purpose

Who can read text Earful puts on the clipboard, and for how long.

## ADDED Requirements

### Requirement: Clipboard helpers carry the history hint
The system SHALL put text on the clipboard only through arboard with the history hint, or through `wl-copy` with
`--sensitive`. For a `wl-copy` older than 2.3.0, which refuses `--sensitive`, it SHALL retry once without the flag,
and that copy carries no hint. It SHALL NOT use `xclip` or `xsel`. Text from `result.copy` SHALL be sanitised like
any other delivered text.

#### Scenario: arboard fails on X11
- **GIVEN** an X11 session where arboard cannot set the clipboard, even after reconnecting, and `xclip` is
  installed
- **WHEN** text is delivered to the clipboard
- **THEN** `xclip` is not run, and the outcome is `kept` with `clipboard_unavailable` and a `detail` naming the
  arboard error

#### Scenario: An old wl-copy
- **GIVEN** a Wayland session without data-control and a `wl-copy` that refuses `--sensitive`
- **WHEN** text is delivered to the clipboard
- **THEN** `wl-copy` is run again without `--sensitive`, and the outcome is `copied`

#### Scenario: Copying the last result again
- **GIVEN** a last result whose text contains an ESC character
- **WHEN** `result.copy` runs
- **THEN** the clipboard text has no ESC character

### Requirement: arboard's X11 clipboard recovers
When arboard's X11 clipboard has stopped serving (a lost X connection, or a `DestroyNotify` sent by another
client), the system SHALL create a new arboard instance and retry the copy, at most once per copy. When the retry
fails too, the `detail` SHALL say that stopping the service (`earful service stop`) restores the clipboard. A check
SHALL test this reconnect against a real X server on every run of `just check`.

#### Scenario: Another X client stopped arboard's clipboard
- **GIVEN** an X11 session where another client sent a synthetic `DestroyNotify` to Earful's clipboard window
- **WHEN** text is delivered to the clipboard
- **THEN** Earful reconnects to the display, the outcome is `copied`, and the clipboard holds the text

### Requirement: A failed copy says why
When the clipboard cannot be set, a delivery SHALL end `kept` with reason `clipboard_unavailable` and a `detail`
saying what was tried, and `result.copy` SHALL fail with `clipboard_unavailable` and the same message.

#### Scenario: No clipboard at all
- **GIVEN** a session with neither a working X11 display nor a Wayland clipboard Earful can use (no data-control
  and no `wl-copy`)
- **WHEN** text is delivered to the clipboard
- **THEN** the outcome is `kept` with `clipboard_unavailable`, and `detail` says what was tried

### Requirement: Clipboard text stays on this machine
The system SHALL use an X display only when `DISPLAY` names this machine: `:N`, `unix:N`, `unix/:N`, an absolute
socket path, or the loopback hosts `localhost`, `127.0.0.1` and `::1` (also with a `tcp/` prefix), each with an
optional `.S` screen. It SHALL treat any other `DISPLAY` as having no X11 clipboard and SHALL make no X connection
for it. A service started by the CLI SHALL NOT inherit `WAYLAND_SOCKET`.

#### Scenario: A remote DISPLAY
- **GIVEN** `DISPLAY=otherhost:0` and no Wayland
- **WHEN** text is delivered to the clipboard
- **THEN** nothing connects to `otherhost`, and the outcome is `kept` with `clipboard_unavailable` and the detail
  "DISPLAY=otherhost:0 is on another host; Earful uses only a display on this machine"

#### Scenario: X11 forwarded by ssh -X
- **GIVEN** `DISPLAY=localhost:10.0`, as `ssh -X` sets it
- **WHEN** text is delivered to the clipboard
- **THEN** the X display is used, and the outcome is `copied`

#### Scenario: Starting the service from a Wayland client
- **GIVEN** a CLI run with `WAYLAND_SOCKET` and `WAYLAND_DISPLAY` set
- **WHEN** it starts the service
- **THEN** the service's environment has `WAYLAND_DISPLAY` and no `WAYLAND_SOCKET`

### Requirement: Clipboard text is cleared after a while
The system SHALL clear text it put on the clipboard `clipboard_clear_s` seconds after that copy, only while it
still owns the clipboard, on X11 and through `wl-copy`. A newer copy SHALL restart the delay, and a delay SHALL
clear only the text that started it. When the service exits, the `wl-copy` processes it still keeps for a clear
SHALL end with it.

#### Scenario: Nobody copied since
- **GIVEN** dictated text on the X11 clipboard and `clipboard_clear_s` of 60
- **WHEN** 60 s pass and no other app copied anything
- **THEN** the clipboard no longer holds the text

#### Scenario: The person copied something since
- **GIVEN** dictated text on the clipboard, then the person copies a link
- **WHEN** the delay passes
- **THEN** the clipboard still holds the link

#### Scenario: Two dictations in a row
- **GIVEN** `clipboard_clear_s` of 60, text A copied at 0 s and text B at 50 s
- **WHEN** 60 s have passed since A
- **THEN** the clipboard still holds B, and B is cleared at 110 s

### Requirement: The clear delay is a setting
`clipboard_clear_s` SHALL default to 60, SHALL keep the text until replaced when 0, and `config.set` SHALL accept 0
to 86400 and refuse other values. The system SHALL NOT clear on Wayland compositors with data-control, and the
setting's description SHALL say so.

#### Scenario: Clearing is off
- **GIVEN** `clipboard_clear_s` of 0
- **WHEN** dictated text is copied and an hour passes
- **THEN** the clipboard still holds the text, and no `wl-copy` is kept waiting

#### Scenario: Out of range
- **WHEN** a client sets `clipboard_clear_s` to 86401
- **THEN** `config.set` refuses it with `invalid_config` naming `clipboard_clear_s`
