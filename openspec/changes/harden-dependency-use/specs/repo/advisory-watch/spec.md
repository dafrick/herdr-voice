# Spec Delta

## Purpose

Catching security advisories for Earful's dependencies that RustSec does not carry.

## ADDED Requirements

### Requirement: Repository advisories of critical native dependencies are watched
The repo SHALL check, at least weekly and on every change to Earful's `Cargo.lock`, the GitHub repository
advisories of aws/aws-lc-rs and aws/aws-lc, and SHALL report any advisory that affects a locked version.

#### Scenario: An advisory affects the locked aws-lc-rs
- **GIVEN** a repository advisory for aws-lc-rs whose affected range includes the version in `Cargo.lock`
- **WHEN** the watch runs
- **THEN** it fails naming the advisory, and the scheduled run opens or updates an issue

#### Scenario: Only patched versions are locked
- **GIVEN** advisories whose affected ranges exclude every locked version
- **WHEN** the watch runs
- **THEN** it passes
