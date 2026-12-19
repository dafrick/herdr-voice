# Proposal

## Why

ADR 0020 lets an AI agent write an audit that counts only once a person approves it. The owner now reviews deep
audits of whole crate families and decides on each audit, but the decisions, the owner's conditions and comments,
and the governance behind tier 1 and tier 2 entries had no place in the repo. The approval itself was only a change
of `who` that nothing checked.

## What Changes

- A review file per crate family in `modules/earful/supply-chain/reviews/`: the dated report, a re-review date and a
  Decision block (status, by whom, date, conditions, comments).
- `audits.toml` notes of a family's audits shrink to a summary and a pointer; tier 1 and tier 2 entries point to the
  family's governance section.
- `vet-check` fails when an audit's pending marker and its `who` disagree, and prints how many audits still await a
  person's review. It does not block on pending audits.
- The 55 audits the owner approved are applied, with his conditions and comments; the seven deep-audit reports are
  added, pending his review.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `repo/supply-chain` (added by `require-exemption-approval`): an AI agent's audit carries a pending marker that
  matches `who`, and pending audits are reported.

## Impact

`scripts/check/vet.ts` and its tests; `modules/earful/supply-chain/` (`audits.toml`, `reviews/`, README).
