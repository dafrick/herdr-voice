# Spec Delta

## Purpose

Finish with send, process in the background, and start the next dictation while earlier ones are processed.
How herdr-voice offers and shows this is in `herdr-voice/send-immediately-ui`.

## ADDED Requirements

### Requirement: Finish with send
The system SHALL let a client finish a dictation either with insert only or with send, where send delivers the
text and then presses Enter in the target. A setting SHALL choose which of the two a finish without the choice
does.

#### Scenario: Finish with send
- **GIVEN** a dictation is recording in a Claude Code pane
- **WHEN** a client finishes it with send
- **THEN** the text is pasted, Enter is pressed and Claude Code receives the prompt

#### Scenario: Send in a shell
- **GIVEN** a dictation finished with send in a shell pane
- **THEN** the shell runs the line it received

### Requirement: Processing needs no attention
The system SHALL transcribe, clean and deliver a finished dictation without further input, regardless of which
pane, tab or app has focus and whether any client is visible.

#### Scenario: Switch apps
- **GIVEN** the person finished with send in pane A
- **WHEN** they switch to their browser before transcription ends
- **THEN** the prompt is sent in pane A

### Requirement: Next dictation while processing
The system SHALL let a client start a new dictation while up to 3 earlier ones are still transcribing, cleaning
or delivering. Deliveries into the same target SHALL keep their order.

#### Scenario: Two agents in a row
- **GIVEN** a dictation for pane A is transcribing
- **WHEN** a client starts a dictation for pane B
- **THEN** a recording for pane B starts, and pane A still receives its text

#### Scenario: Queue full
- **GIVEN** 3 dictations are still processing
- **WHEN** a client requests a start
- **THEN** no recording starts and the request fails with `busy` and reason `queue_full`
