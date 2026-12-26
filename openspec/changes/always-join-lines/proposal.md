# Proposal

## Why

A security review asked that a dictated line break can never act as Enter in a terminal (#172). Today the
`herdr-terminal` sink keeps line breaks inside a bracketed paste when the program's mode, read from this delivery's
attach, says paste is on. That is "unless paste mode is confirmed", not "never": a program can turn bracketed paste
off after the last read, and a program can set `?2004h` and still take a pasted newline as Enter. The owner decided
on 2026-12-26: dictated text is always delivered as one line, in every delivery path, with no multi-line setting;
"Everything should be joined into one line", the clipboard included.

## What Changes

- The `herdr-terminal` sink always delivers one line: each run of line breaks (`\n`, `\r`, CRLF, U+2028, U+2029,
  blank lines), with the spaces and tabs around it, becomes one space; line breaks at the start or end are dropped;
  tabs become spaces. This holds with bracketed paste on too: the text is still wrapped in a bracketed paste, but
  holds no line break.
- The session makes the final text and the original transcript one line before any sink gets them, and keeps
  them so: the `return` sink, `result.last` and the kept result are one line too (design 2). The outcome notes
  `joined_lines` whenever two lines were joined, with any sink. A line break only at the ends is dropped without a
  note.
- Every clipboard write is one line: the `clipboard` sink, the clipboard fallback and copying a kept result.
- Protocol 1.4.1: the descriptions of note `joined_lines` and of the `return` sink say the text is one line. No
  type changes.
- The mod already shows "Joined into one line" for the note. Journey J1.3 now expects one line in the terminal,
  on the clipboard and in the popup.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `earful/text-delivery`: one line always, in every sink and the kept result; bracketed paste holds no line break.
- `herdr-voice/herdr-app-ui`: the "Lines joined" note no longer depends on bracketed paste.

## Impact

`modules/earful/crates/earful/src/sink/` (`text.rs`, `mod.rs`, `clipboard.rs`, `herdr/mod.rs`) and
`session/` (`run.rs`, `mod.rs`), their tests and the herdr sink's integration test; `earful-proto` (one description), the schema and generated clients; journey J1.3; Earful's
README and change log; `docs/architecture.md`. Depends on `add-voice-dictation`, whose text-delivery requirements
it changes.
