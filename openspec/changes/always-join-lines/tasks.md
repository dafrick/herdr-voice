# Tasks

Section 1 is one pull request; section 2 is the archive pull request.

## 1. One line always

- [x] 1.1 Failing tests first: multi-line text with bracketed paste on is one line in one paste with `joined_lines`;
  CRLF and blank lines; text ending in a line break; paste off unchanged; the herdr sink's integration test
- [x] 1.2 `text::join_lines` collapses runs and trims the ends; the herdr sink joins on every delivery (design 1)
- [x] 1.3 The `joined_lines` description, the schema and the clients; journey J1.3 ("Pasted", "Pane closed",
  "Insert again"); Earful's change log and README; `docs/architecture.md`; the other changes' wording (design 4)
- [x] 1.4 One line everywhere (design 2): failing tests first for the kept result, the `return` sink, the
  clipboard sink, the fallback and `for_clipboard`; then `text::one_line` in the session and `for_clipboard` at
  every clipboard write
- [x] 1.5 Review of #176, failing tests first: a `last.json` with line breaks is read as one line (`result.last`,
  `result.copy`, `earful last`); control characters go before lines are joined; NEL, VT and FF are line breaks;
  the `joined_lines` description; `add-dictation-pause` design 5

## 2. Archive

- [ ] 2.1 Archive the change
