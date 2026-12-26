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

Line breaks removed at the ends change nothing visible, so they get no note (decision 2 says where the note
comes from).

### 2. Everything is one line, the clipboard and the kept result too

The owner: "Everything should be joined into one line." A person who pastes the clipboard into a terminal without
bracketed paste would otherwise submit at the first line break, so the clipboard gets no line break either.

- **At the source.** Right after the replacement rules, the session makes the final text and the original
  transcript one line (`text::one_line`: the line breaks of `sanitize`, which are CR, LF, NEL, VT, FF and
  U+2028/U+2029; other control characters go before lines are joined, so a line of only a BEL is blank;
  bidirectional controls stay, for the sinks to remove). NEL, VT and FF were dropped before, which glued words
  together; as line breaks they become a space. Every sink, `event.result`, `result.last`
  and the kept result get that one line, the `return` sink too. When lines were joined, the session notes
  `joined_lines` on the outcome, whatever the sink, so the person is told the text changed.
- **At every clipboard write.** The `clipboard` sink, the clipboard fallback, `result.copy` (final or original)
  and `SystemClipboard::set_text` itself use `text::for_clipboard`: sanitised, then joined. So a kept result from
  an older Earful, which may still hold line breaks, is copied as one line too.
- **When a kept result is read.** `last.json` from Earful 0.1.1 may hold line breaks, so `session::last::read`
  makes its text and original one line, for `result.last`, `earful last`, Copy and Insert alike.
- **In the herdr sink.** It still joins (decision 1), for the same reason. For a dictation the text is already one
  line, so the note comes from the session alone; "Insert" and "Insert again" deliver the kept line without a
  second note.

### 3. The protocol

Only descriptions change, inside protocol 1.4.1 (not yet released), which `compat-check` already counts as a
patch: `joined_lines`, and the `return` sink's text, which is now one line without control characters but not
fully sanitised (bidirectional controls stay). No client needs to change: the mod shows "Joined into one line" for
the note on any delivered outcome.

### 4. Other changes

`add-send-immediately` presses Enter after the line, so a send still submits one line, never one per line break.
`add-dictation-history` delivers with "the base change's insertion rules", which now means one line.

## Risks / Trade-offs

- [A person who wanted line breaks, in an agent's input or on the clipboard] → They get one line and the note. No
  setting, by the owner's decision; the line breaks are not kept anywhere.
- [Paste mode read wrong] → Only the wrapper is wrong: a program without paste mode gets the markers typed as
  keys, as before; no line break is sent either way.
