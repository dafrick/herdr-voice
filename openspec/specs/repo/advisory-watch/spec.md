# repo/advisory-watch Specification

## Purpose
Catching security advisories for Earful's dependencies that RustSec does not carry.

## Requirements

### Requirement: Repository advisories of critical native dependencies are watched
The repo SHALL check, at least weekly and on every change to Earful's `Cargo.lock`, the GitHub repository
advisories of aws/aws-lc-rs and aws/aws-lc, and SHALL report any advisory that affects a locked version. An
advisory whose range it cannot read SHALL count as affecting, and a failed request SHALL fail the watch. The check on
a change to `Cargo.lock` SHALL NOT be required for a merge.

#### Scenario: An advisory affects the locked aws-lc-rs
- **GIVEN** a repository advisory for aws-lc-rs whose affected range includes the version in `Cargo.lock`
- **WHEN** the watch runs
- **THEN** it fails naming the advisory, and the scheduled run opens or updates an issue

#### Scenario: Only patched versions are locked
- **GIVEN** advisories whose affected ranges exclude every locked version
- **WHEN** the watch runs
- **THEN** it passes

#### Scenario: GitHub's API is down
- **WHEN** the watch cannot list the advisories
- **THEN** it fails with the API's error, and a pull request can still be merged
