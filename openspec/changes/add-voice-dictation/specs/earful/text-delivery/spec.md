# Spec Delta

## Purpose

Defines how Earful hands finished text to where it should go. A client picks a sink when it starts a
dictation: `return` (the client inserts the text itself), `clipboard`, or `herdr-terminal` (Earful pastes into a
herdr terminal). The herdr-terminal rules keep text from ever being submitted or sent to the wrong place.

## ADDED Requirements

### Requirement: Sink is chosen at start
The system SHALL take the sink, and the target when the sink needs one, as part of the start request, and SHALL
check that the target exists before recording starts.

#### Scenario: Unknown terminal
- **WHEN** a client starts a dictation with sink `herdr-terminal` and a terminal that does not exist
- **THEN** no recording starts and the client gets error `target_not_found`

### Requirement: Return sink
With the `return` sink, the system SHALL deliver nothing itself and SHALL make the final text available to clients
through the result event and the last-result request, with outcome `returned`. The owning client SHALL receive the
result event before the state event that ends the dictation.

#### Scenario: Native client
- **GIVEN** a client subscribed to result events started a dictation with sink `return`
- **WHEN** the dictation finishes
- **THEN** the client receives the text in a result event and inserts it into its own input
- **AND** the result event comes before the state event in which the dictation has ended

### Requirement: Clipboard sink
With the `clipboard` sink, the system SHALL put the final text on the system clipboard, with outcome `copied`, and
SHALL keep the text as the last result if the clipboard is unavailable.

#### Scenario: No clipboard
- **GIVEN** the desktop offers no clipboard access to Earful
- **WHEN** a dictation with sink `clipboard` finishes
- **THEN** the outcome is `kept` with reason `clipboard_unavailable` and the text is the last result

### Requirement: herdr-terminal sink is feature-gated
The `herdr-terminal` sink SHALL be the only part of Earful that talks to herdr-core, and SHALL be a build feature
that release builds enable. A build without it SHALL report the sink as unavailable in its handshake.

#### Scenario: Build without the sink
- **GIVEN** Earful was built without the herdr feature
- **WHEN** a client asks for sink `herdr-terminal`
- **THEN** the start fails with error `sink_unavailable`

### Requirement: Target is captured at start
The system SHALL record the target terminal given when a dictation starts and SHALL deliver the result only to
that terminal, regardless of where focus is when transcription finishes.

#### Scenario: Focus moved during transcription
- **GIVEN** a dictation started in terminal t3
- **WHEN** the person focuses terminal t5 before transcription finishes
- **THEN** the text is inserted into t3, not t5

### Requirement: Text is never submitted
The system SHALL insert dictated text without pressing Enter or any other submit key, and SHALL NOT use
any herdr or herdr-core operation that submits.

#### Scenario: Agent input box
- **GIVEN** the target terminal runs a coding agent waiting for input
- **WHEN** a dictation is inserted
- **THEN** the text appears in the agent's input and the agent has not received a message

### Requirement: Back-to-back dictations
The herdr-terminal sink SHALL put one space before the text it types when the last text it typed went to the same
terminal and did not end in whitespace, and the new text starts with a word character (a letter or a digit), so
dictations in a row do not run together. Text that did not reach the terminal (a clipboard fallback) SHALL NOT
count as the last text typed.

#### Scenario: Two dictations in a row
- **GIVEN** a dictation typed "Add a test." into terminal t3
- **WHEN** the next dictation into t3 gives "Then run it"
- **THEN** t3 receives " Then run it", so its input reads "Add a test. Then run it"

#### Scenario: No space where none is needed
- **WHEN** the last text typed into the terminal ended in whitespace, the new text starts with punctuation such as
  ",", or the last text went to another terminal
- **THEN** the new text is typed as it is

### Requirement: Inserted text is a paste
The system SHALL deliver text as a single bracketed paste when the target program has enabled bracketed
paste mode, so multi-line dictation stays one draft.

#### Scenario: Multi-line text
- **GIVEN** the target program has bracketed paste enabled
- **WHEN** the transcript contains a line break
- **THEN** the program receives one paste containing both lines and nothing is submitted

### Requirement: Line breaks are joined without bracketed paste
When the target program has not enabled bracketed paste mode, the system SHALL replace each line break with a
space and type the text as one line, because a typed line break would act as Enter. The delivery result SHALL
say that lines were joined, and the kept result SHALL keep the original line breaks.

#### Scenario: Single line without bracketed paste
- **GIVEN** the target program has not enabled bracketed paste
- **WHEN** a one-line transcript is inserted
- **THEN** the text is typed and nothing is submitted

#### Scenario: Multiple lines without bracketed paste
- **GIVEN** the target program has not enabled bracketed paste
- **WHEN** a transcript containing a line break finishes
- **THEN** the text is typed as one line with a space at each break, nothing is submitted, and the result notes
  `joined_lines`

### Requirement: Control characters are removed
The system SHALL remove control characters other than newline and tab from the text before insertion, so
a transcript or a replacement rule cannot inject escape sequences or end the paste early.

#### Scenario: Escape in a replacement rule
- **GIVEN** a replacement rule produces text containing ESC
- **WHEN** it is inserted
- **THEN** the ESC character is not sent to the terminal

### Requirement: Size limit
The system SHALL refuse to insert text larger than 64 KiB and SHALL fall back to the clipboard instead.

#### Scenario: Oversized result
- **GIVEN** a transcript larger than 64 KiB
- **THEN** nothing is inserted and the outcome is `fallback_copied` with reason `too_large`

### Requirement: Clipboard fallback
When the text cannot be delivered to its target, the system SHALL put it on the clipboard instead of inserting it
anywhere else, SHALL keep it as the last result, and SHALL end with outcome `fallback_copied` and a reason. If the
clipboard is unavailable too, the outcome SHALL be `kept` with that reason. Enter SHALL NOT be pressed either way.

#### Scenario: Terminal exited
- **GIVEN** the target terminal exited during transcription
- **WHEN** transcription finishes
- **THEN** nothing is inserted anywhere, the text is on the clipboard and the outcome is `fallback_copied` with
  reason `target_gone`

#### Scenario: Insert fails
- **GIVEN** herdr-core refuses the paste into the target terminal
- **WHEN** the dictation is delivered
- **THEN** the text is on the clipboard and the outcome is `fallback_copied` with reason `insert_failed`

#### Scenario: Finished with send
- **GIVEN** a dictation finished with send and its terminal exited
- **WHEN** it falls back to the clipboard
- **THEN** no Enter is pressed anywhere

#### Scenario: No clipboard either
- **GIVEN** the target terminal exited and the desktop offers no clipboard access to Earful
- **WHEN** transcription finishes
- **THEN** the outcome is `kept` with reason `target_gone`, and the text is the last result

### Requirement: Remote terminals
The system SHALL insert into terminals on other machines when herdr-core can reach them by address, with
the same no-submit and sanitising guarantees as local terminals.

#### Scenario: Terminal on a joined machine
- **GIVEN** the target terminal is `box/t7` on a machine herdr-core is connected to
- **WHEN** a dictation finishes
- **THEN** the text is pasted into `box/t7` without Enter
