# Spec Delta

## Purpose

How Earful carries its config, history and stats forward from one version to the next without losing data.

## ADDED Requirements

### Requirement: Files migrate forward
The system SHALL store a format version in config, history and stats, migrate older formats forward on first
start with a backup of the original, and SHALL NOT rewrite a file written by a newer version.

#### Scenario: History format changes
- **GIVEN** history files in format 1 and an Earful that writes format 2
- **WHEN** it starts
- **THEN** the files are migrated, a backup of format 1 exists, and listing history returns the same entries

#### Scenario: File from a newer version
- **GIVEN** a config written by a newer Earful
- **WHEN** an older Earful starts
- **THEN** it leaves the file unchanged and reports that it is too old to read it
