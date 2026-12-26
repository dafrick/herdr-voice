# Proposal

## Why

A security review asked that a dictated line break can never act as Enter in a terminal (#172). Today the
`herdr-terminal` sink keeps line breaks inside a bracketed paste when the program's mode, read from this delivery's
attach, says paste is on. That is "unless paste mode is confirmed", not "never": a program can turn bracketed paste
off after the last read, and a program can set `?2004h` and still take a pasted newline as Enter. The owner decided
on 2026-12-26: dictated text is always delivered as one line, in every delivery path, with no multi-line setting.

## What Changes

- The `herdr-terminal` sink always delivers one line: each run of line breaks (`\n`, `\r`, CRLF, U+2028, U+2029,
  blank lines), with the spaces and tabs around it, becomes one space; line breaks at the start or end are dropped;
  tabs become spaces. This holds with bracketed paste on too: the text is still wrapped in a bracketed paste, but
  holds no line break.
- The delivery notes `joined_lines` whenever two lines were joined, with paste on or off. A line break only at the
  ends is dropped without a note.
- The clipboard sink and the clipboard fallback keep line breaks: they never type (design 2). The kept result keeps
  them too, for Copy.
- Protocol 1.4.1: the description of note `joined_lines` no longer says "because the terminal had no bracketed
  paste". No type changes.
- The mod already shows "Joined into one line" for the note. Journey J1.3 now expects one line, and that note,
  after a paste and after Insert.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `earful/text-delivery`: one line always; bracketed paste holds no line break.
- `herdr-voice/herdr-app-ui`: the "Lines joined" note no longer depends on bracketed paste.

## Impact

`modules/earful/crates/earful/src/sink/text.rs` and `sink/herdr/mod.rs`, their tests and the herdr sink's
integration test; `earful-proto` (one description), the schema and generated clients; journey J1.3; Earful's
README and change log; `docs/architecture.md`. Depends on `add-voice-dictation`, whose text-delivery requirements
it changes.
