# Proposal

## Why

ADR 0020 says an exemption is a stopgap that a code owner approves and that has an end. `vet-check` only made sure
each exemption had notes, so an exemption without an approver or an end merged unnoticed.

## What Changes

- `vet-check` refuses an exemption whose notes do not end with who approved it and when it ends (a date or an
  event).
- An exemption the code owner has not approved yet may say "Approval pending (@<handle>)" instead, with its end.
  `vet-check` accepts that until a fixed date and fails after it, so a pending approval does not stay unnoticed.
- Earful's exemptions are rewritten in that form, and the crates with enough outside evidence or a supplier
  assessment get `trusted` entries instead (ADR 0020, tiers 1 and 2).

## Capabilities

### New Capabilities

- `repo/supply-chain`: exemptions name an approver and an end, or a pending approval until a set date.

### Modified Capabilities

None.

## Impact

`scripts/check/vet.ts` and its tests; `modules/earful/supply-chain/`; the procedure in its README.
