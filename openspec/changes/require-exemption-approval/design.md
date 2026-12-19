# Design

## Context

ADR 0020 sets the rule; Earful's supply-chain README holds the note formats.

## Decisions

1. **The form is a sentence at the end of the notes**, not a new field: cargo-vet's exemptions have no field for
   an approver or an end.
2. **A pending approval has a deadline in the check** (`PENDING_UNTIL` in `scripts/check/vet.ts`), not in each
   note: the owner asked for the exact text "Approval pending (@dafrick)", and one date is easier to see and move
   than one per exemption. After it, `vet-check` fails until each pending exemption is approved or removed, or the
   code owner moves the date.
3. **The check does not judge the end**: whether a date is at most 90 days away or an event fits the crate is
   review's job (ADR 0002), as is a `trusted` entry's tier.
