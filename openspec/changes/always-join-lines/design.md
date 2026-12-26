# Design

## Context

`sink::text::sanitize` turns `\r`, CRLF, U+2028 and U+2029 into `\n` and drops other control characters. The
herdr sink then sent a bracketed paste with the line breaks kept when the program's last `?2004h/l` said on, and
`join_lines` (each `\n` and tab a space) otherwise (`sink/herdr/mod.rs`, `paste.rs`). Issue #172 lists the two
gaps of that rule; the owner chose to join lines in every delivery.

## Decisions

### 1. One line, always, in the herdr sink

`join_lines` runs on every delivery, whatever the paste mode. A run of line breaks, together with the spaces and
tabs on either side of it, becomes one space, so a blank line or `"a \n b"` does not leave a double space; a run at
the start or end is removed, so a transcript ending in a newline does not end in a space. Tabs elsewhere become
spaces, as before. Sanitising already turned every other line break into `\n`, so the typed bytes can hold no
`\n`, `\r` or other byte that acts as Enter; a debug assertion says so.

The paste mode still decides the wrapper: with bracketed paste on, the line is sent as one bracketed paste, so the
program still takes the text as a paste and not as keys (a `?` or `/` is not a shortcut). Paste mode detection
stays as it is, since it now only picks the wrapper.

`joined_lines` is noted when a line break was turned into a space, with paste on or off, so the person is told the
text changed. Line breaks removed at the ends change nothing visible, so they get no note.

### 2. The clipboard keeps line breaks

The `clipboard` sink and the clipboard fallback put text on the clipboard and never type it; the person pastes it
with their own terminal or app, which is their action, not a dictated Enter. So they keep line breaks, as do the
kept result and Copy. "Insert" and "Insert again" from the kept result go through `result.deliver` and the herdr
sink, so they are one line too.

### 3. The protocol

Only the description of `joined_lines` changes, inside protocol 1.4.1 (not yet released), which `compat-check`
already counts as a patch. No client needs to change: the mod shows "Joined into one line" for the note whatever
the paste mode.

### 4. Other changes

`add-send-immediately` presses Enter after the line, so a send still submits one line, never one per line break.
`add-dictation-history` delivers with "the base change's insertion rules", which now means one line.

## Risks / Trade-offs

- [A person who wanted line breaks in an agent's input] → They get one line and the note; Copy keeps the line
  breaks. No setting, by the owner's decision.
- [Paste mode read wrong] → Only the wrapper is wrong: a program without paste mode gets the markers typed as
  keys, as before; no line break is sent either way.
