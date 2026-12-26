# Spec Delta

## Purpose

Dictated text reaches a terminal as one line, so a line break can never act as Enter.

## RENAMED Requirements

- FROM: `### Requirement: Line breaks are joined without bracketed paste`
- TO: `### Requirement: Text is always one line`

## MODIFIED Requirements

### Requirement: Inserted text is a paste
The system SHALL deliver text as a single bracketed paste when the target program has enabled bracketed
paste mode, so the program takes it as a paste and not as keys. The paste SHALL hold one line, as the requirement
"Text is always one line" says.

#### Scenario: Multi-line text with bracketed paste
- **GIVEN** the target program has bracketed paste enabled
- **WHEN** the transcript contains a line break
- **THEN** the program receives one paste holding one line, with a space where the line break was, nothing is
  submitted, and the result notes `joined_lines`

### Requirement: Text is always one line
The system SHALL deliver text into a terminal as one line, whether or not the target program has enabled bracketed
paste mode, because a line break can act as Enter. Each run of line breaks (carriage return, newline, both
together, Unicode's line and paragraph separators, and blank lines), together with the spaces and tabs next to it,
SHALL become one space; line breaks at the start or end of the text SHALL be removed; each other tab SHALL become a
space. The text sent SHALL hold no byte that can act as Enter. The delivery result SHALL note `joined_lines` when
lines were joined, and the kept result SHALL keep the original line breaks.

#### Scenario: Single line without bracketed paste
- **GIVEN** the target program has not enabled bracketed paste
- **WHEN** a one-line transcript is inserted
- **THEN** the text is typed and nothing is submitted

#### Scenario: Multiple lines without bracketed paste
- **GIVEN** the target program has not enabled bracketed paste
- **WHEN** a transcript containing a line break finishes
- **THEN** the text is typed as one line with a space at each break, nothing is submitted, and the result notes
  `joined_lines`

#### Scenario: Carriage returns and blank lines
- **WHEN** the text holds `one\r\ntwo\n\n\nthree`
- **THEN** the terminal receives `one two three`

#### Scenario: Text ending in a line break
- **WHEN** the text is `done\n`
- **THEN** the terminal receives `done`, with no space after it and no note
