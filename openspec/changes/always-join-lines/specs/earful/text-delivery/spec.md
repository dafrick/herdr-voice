# Spec Delta

## Purpose

Dictated text is one line in every path (terminal, clipboard, `return`, the kept result), so a line break can
never act as Enter, also when the person pastes it into a terminal.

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
The system SHALL make a dictation's final text and its original transcript one line before any sink gets them,
SHALL keep them as one line, and SHALL put only one line on the clipboard (the `clipboard` sink, the clipboard
fallback and copying a kept result), whether or not a target program has enabled bracketed paste mode, because a
line break can act as Enter wherever the text is typed or pasted. Control characters SHALL be removed before lines are joined, so a
line holding only control characters counts as blank. Each run of line breaks (carriage return, newline, both
together, NEL, VT, FF, Unicode's line and paragraph separators, and blank lines), together with the spaces and
tabs next to it, SHALL become one space; line breaks at the start or end of the text SHALL be removed; each other
tab SHALL become a space where the text is typed, pasted or copied. The text sent to a terminal or the clipboard
SHALL hold no byte that can act as Enter. The outcome SHALL note `joined_lines` when lines were joined. A result
kept by an earlier version with line breaks SHALL be read as one line.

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

#### Scenario: Clipboard
- **WHEN** a dictation with sink `clipboard`, or one that falls back to the clipboard, has a line break
- **THEN** the clipboard holds one line, with a space at the break

#### Scenario: A line of only control characters
- **WHEN** the text holds `a`, a line holding only BEL, and `b`
- **THEN** it becomes `a b`, with one space

#### Scenario: Other line breaks
- **WHEN** the text holds NEL, VT or FF between two words
- **THEN** a space separates the words

#### Scenario: Result kept by an earlier version
- **GIVEN** the kept result was written with line breaks by an earlier version
- **WHEN** a client reads it with `result.last` or `earful last`, or copies it
- **THEN** it gets one line

#### Scenario: Kept result and return sink
- **WHEN** a dictation with a line break finishes, with any sink
- **THEN** the kept result, `result.last` and the result event hold one line, the outcome notes `joined_lines`,
  and copying the kept result puts that one line on the clipboard
