# Proposal

## Why

The `main` ruleset requires no approvals and has "Require review from Code Owners" on (`narrow-code-owners`).
GitHub enforces code owners' review only when at least one approval is required, so a pull request that changes a
path the owner owns can merge without them: #240, which changes `.github/workflows/ci.yml`, showed as mergeable with
no review. The owner turned down requiring one approval on every pull request, and accepted a check of the repo's
own instead, with the gap below written down.

## What Changes

- A new check, `owner-approval` (`.github/workflows/owner-approval.yml`), fails when a pull request changes a path
  `.github/CODEOWNERS` gives @dafrick and @dafrick's latest review is not an approval of the pull request's current
  head commit. A pull request that touches no such path passes at once.
- A review re-runs that check (`.github/workflows/owner-approval-rerun.yml`), so its result follows the review.
- `actions-check` lets those two jobs, and no other, run an inline Python script instead of a just recipe, as long
  as they use no action; `suppress-check` asks a reason of every zizmor ignore comment.
- Known gap: the ruleset matches a check by its name, so a pull request could add a workflow of its own with a job
  of the same name and post a pass. The check stops mistakes, not someone going around it on purpose. Releases are
  guarded separately: only the owner can approve the `release` environment.

## Capabilities

### New Capabilities

- `repo/owner-approval`: a pull request that changes an owned path needs the owner's approval of its latest commit,
  checked by `owner-approval`.

### Modified Capabilities

None.

## Impact

Two new workflows; `scripts/check/actions.ts`, `scripts/check/suppress.ts` and their tests; a test of the
workflows' scripts (`scripts/owner-approval.test.ts`); `CONTRIBUTING.md`. The `main` ruleset gets `owner-approval`
as a required check (tasks, group 2).
