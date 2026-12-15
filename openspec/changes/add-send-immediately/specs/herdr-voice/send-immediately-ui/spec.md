# Spec Delta

## Purpose

How herdr-voice lets the person finish with send and shows dictations still processing.

## ADDED Requirements

### Requirement: Send key and default
A setting SHALL choose whether the ■ button and the toggle key finish with insert only or with send, and a second
key (default Ctrl+Shift+Space) SHALL do the other.

#### Scenario: Send by key
- **GIVEN** send is not the default and a dictation is recording in a Claude Code pane
- **WHEN** the person presses Ctrl+Shift+Space
- **THEN** the mod finishes the dictation with send and Claude Code receives the prompt

### Requirement: Queue full
The mod SHALL show "Busy · N processing" when a start fails because the queue is full.

#### Scenario: Queue full
- **GIVEN** 3 dictations are still processing
- **WHEN** the person presses the key
- **THEN** no recording starts and the control shows "Busy · 3 processing"

### Requirement: Processing shown in the control
The mod SHALL show the number of dictations still processing as a small badge on the mic, and SHALL show each
outcome in the control's notification form, naming the target when it is not the focused pane.

#### Scenario: Sent elsewhere
- **GIVEN** the person is in pane B
- **WHEN** pane A's dictation is sent
- **THEN** the control shows "Sent · api · claude" and the badge count drops
