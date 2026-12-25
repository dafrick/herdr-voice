# Spec Delta

## ADDED Requirements

### Requirement: CodeQL before the merge
CodeQL SHALL analyse every pull request to `main`, as well as `main` itself and weekly.

#### Scenario: A pull request
- **WHEN** a pull request to `main` is opened or updated
- **THEN** the CodeQL workflow analyses it and its findings show on the pull request

### Requirement: The gallery is checked every night
Every night, CI SHALL check on `main` that `gallery/herdr-voice/` equals the published herdr-voice release zip its
`mod.json` names, that the zip matches the release's `SHA256SUMS`, and that `gh attestation verify` accepts the zip
for this repository. A failure SHALL open or update the `main-red` issue.

#### Scenario: A release asset was replaced
- **GIVEN** a gallery folder that matches a release zip with no valid attestation
- **WHEN** the nightly gallery check runs
- **THEN** it fails with `gallery.attestation`, naming the zip, and the `main-red` issue says so
