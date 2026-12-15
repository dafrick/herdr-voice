# 0012. Fix the target at start and submit only when asked

- Status: Accepted
- Date: 2026-12-15
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: `test`, review

## Summary

In the context of dictated text landing in coding agents and shells, facing the risk of text going to the wrong
place or being sent before the person checked it, we decided that the target is fixed at start, that text never
goes to whatever has focus, that nothing is submitted unless asked for that dictation, and that text which cannot
be inserted goes to the clipboard with a visible message, and not following focus nor auto-submitting, to achieve
predictable, safe delivery, accepting that a fallback replaces what was on the clipboard.

## Context

Dictation takes seconds to minutes; people switch panes and apps meanwhile. Pressing Enter in an agent sends a
prompt; in a shell it runs a command. Some people want to talk and move on without checking the text ("send
immediately"). When the text cannot go where it should (the pane closed, the insert failed, the text is too large), the person
still wants it with the least effort: the clipboard is the one place every program can paste from. Every UI,
present and future, must give the same guarantees.

## Options considered

1. **Deliver to the focused place at the end**: convenient if you stay put, dangerous if you do not.
2. **Never submit, ever**: safest, but rules out the talk-and-move-on workflow.
3. **Fixed target; submit only on an explicit, per-dictation request**: predictable, supports both workflows.

When the target fails:

1. **Keep the text for copy**: nothing changes without the person, but recovering takes a click.
2. **Fall back to the clipboard and say so**: one paste away, never typed anywhere; it replaces the clipboard.

## Decision

- The target MUST be recorded when a dictation starts, and text MUST be delivered only there.
- If the text cannot be delivered to the target (the target is gone or unreachable, the insert failed, or the
  text is over the size limit), Earful MUST put it on the clipboard instead, with a distinct fallback outcome and a
  reason, and MUST keep it as the last result. It MUST NOT be typed anywhere else, and Enter MUST NOT be pressed.
- Every client MUST show a fallback to the person where they are looking, as a warning that says where the text
  went (for example "Copied to clipboard"); a fallback MUST NOT be silent. The reason MAY be shown on request.
- If the clipboard fails too, or the chosen sink was the clipboard, the text MUST be kept with its own outcome and a
  reason, and the person told.
- With the `return` sink the client inserts the text itself; a client that cannot SHOULD fall back the same way
  through `result.copy` and say so.
- Text MUST be delivered without Enter, unless the dictation was finished with "send" (a setting or a separate key,
  `add-send-immediately`); then Enter is pressed once, after the whole text.
- Every way a dictation can end without delivery MUST keep the text and say why, except a cancel.
- Line breaks MUST NOT be typed as Enter where the target cannot take a paste.
- Every sink MUST follow these rules.

## Consequences

- People can switch panes, tabs or apps while their dictation is processed.
- "Send" in a shell runs the line; that is the person's explicit choice and the setting says so.
- A failed insert costs one paste. The fallback replaces what was on the clipboard; the message makes that
  visible, and the old content is not restored.
- Dictated text sits on the clipboard, where other programs can read it, but only after a failure; ADR 0013 still
  holds because the clipboard is local.
- Each sink must implement these rules, and tests cover each way delivery can fail.

## Links

- ADR 0011, ADR 0013, `docs/architecture.md` principles 3–5.
