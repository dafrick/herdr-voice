# Proposal

## Why

A security review found two gaps in what CI checks. CodeQL runs only on `main` and weekly (fast-checks design 3),
so a finding shows only after the merge. And herdr.dev/mods installs from `gallery/herdr-voice/` on `main`, but CI
checks that folder only when a pull request changes it, and never checks the release zip's build attestation: a
bad state there, or a release whose zip was replaced, would reach people unnoticed.

## What Changes

- CodeQL also runs on pull requests to `main`. Its results show on the pull request; the `main` ruleset does not
  require it (the owner can add it).
- A nightly workflow, `gallery.yml`, runs `just gallery-release-verify` on `main`: the gallery check of
  `gallery-verify` (the folder equals the published release zip its `mod.json` names, the zip matches
  `SHA256SUMS`), and `gh attestation verify` on that zip, which must be signed by the mod's release workflow at
  its tag. A failure opens or updates the `main-red` issue, as the nightly release dry runs do.

## Capabilities

### New Capabilities

- `repo/release-verification`: CodeQL before the merge and the nightly gallery check.

### Modified Capabilities

None. This replaces fast-checks design 3's "CodeQL runs on main and weekly, not on pull requests".

## Impact

`.github/workflows/codeql.yml`, `.github/workflows/gallery.yml`, `scripts/check/gallery.ts` and its test, the
`justfile`, `scripts/journeys/select.ts`. Pull requests take a few minutes more of runner time for CodeQL.
