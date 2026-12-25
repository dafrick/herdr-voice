# Design

## Decisions

### 1. CodeQL on pull requests

`codeql.yml` gains `pull_request` on `main`, with the same three languages and build-mode none. `actions-check`
(zizmor) still covers workflows; CodeQL adds the Rust and JavaScript queries before the merge. The `main-red` job
stays for pushes only. `required` does not wait for CodeQL: it is another workflow, and only the owner can add a
required check to the ruleset.

### 2. The gallery every night

`scripts/check/gallery.ts --attestation` (`just gallery-release-verify`) runs the gallery check and, on the zip it
downloaded and matched with `SHA256SUMS`, `gh attestation verify <zip> -R dafrick/herdr-voice --signer-workflow
dafrick/herdr-voice/.github/workflows/herdr-voice-release.yml --source-ref refs/tags/herdr-voice-v<version>`; `-R`
alone would accept an attestation from any workflow of the repository, one on a pushed branch too. The zip is the
same bytes the folder is compared with, so a passing run says the gallery is a release the mod's release workflow
built at its tag. A failed `gh` is tried once more. `gallery.yml` runs it at 04:29 UTC and by hand; its token reads contents and attestations, and its `report`
job, only for the schedule, runs `just main-red-report`, like the release workflows' nightly runs. It runs every
night, also when `main` has not moved: a release can change under the folder (a deleted or edited asset) without
a commit.

## Risks

- The check needs GitHub's API: a GitHub outage turns `main` red for a night. Downloads and `gh` are retried.
- Until the owner makes CodeQL a required check (add-repo-foundation design 5, owner checklist item 4), a finding on
  a pull request is advisory.
