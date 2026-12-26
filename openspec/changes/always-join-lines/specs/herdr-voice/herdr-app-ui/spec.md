# Spec Delta

## Purpose

The "Joined into one line" note shows whenever lines were joined, with or without bracketed paste.

## MODIFIED Requirements

### Requirement: Notifications in the control
The system SHALL show outcome messages as a notification form of the control itself: it widens to one line of
text and at most one action, stays about 6 seconds (longer while hovered), and then returns to minimal. A cancel SHALL NOT notify, nor
SHALL a successful insert, unless its line breaks were joined into one line.

#### Scenario: Target gone
- **WHEN** a dictation finishes after its terminal exited
- **THEN** the control widens to the warning "Copied to clipboard" with an "Insert" action that inserts into the focused
  terminal

#### Scenario: Any clipboard fallback
- **WHEN** a dictation ends with outcome `fallback_copied`, whatever its reason (target gone, insert failed, too
  large)
- **THEN** the control shows the same warning "Copied to clipboard" with "Insert", and the reason is shown only on
  request, with the last result in the popup

#### Scenario: Lines joined
- **WHEN** text with line breaks is inserted, with or without bracketed paste, and so is joined into one line
- **THEN** the control shows the info note "Joined into one line" with no action and then returns to the mic

#### Scenario: Fallback without a clipboard
- **WHEN** a dictation ends with outcome `kept`
- **THEN** the control widens to "Couldn't copy · text kept" with a "Show" action that opens the popup

#### Scenario: No speech
- **WHEN** a dictation ends with outcome `no_speech`
- **THEN** the control shows "Didn't hear anything" and then returns to the mic

#### Scenario: Microphone lost before any speech
- **WHEN** a dictation ends with outcome `no_speech` and note `mic_lost`
- **THEN** the control shows the warning "Lost the microphone" with "Choose microphone", not "Didn't hear anything"
