# Spec Delta

## Purpose

herdr-voice gives Earful the words of the project the person is dictating into, so branch, file and agent names
come out spelled right.

## ADDED Requirements

### Requirement: Project words at start
When "Use project words" is on, the mod SHALL send with each dictation start, as hints, the git branch of the
start terminal's working folder, the agent names in its workspace, and the names of tracked files at the top of
that folder, without extensions. It SHALL read names only, never file contents, never hidden or untracked files,
and SHALL NOT delay the start of recording for them.

#### Scenario: In a repo
- **GIVEN** the start terminal's folder is a git repo on branch `feat/chunked-joins` with a tracked file
  `transcribe_cpp.rs` and an untracked `.env.local`
- **WHEN** the person starts a dictation
- **THEN** the hints hold `feat/chunked-joins`, `chunked-joins` and `transcribe_cpp`, and nothing from `.env.local`

#### Scenario: Not a repo
- **GIVEN** the start terminal's folder is not a git repo
- **WHEN** the person starts a dictation
- **THEN** the hints hold the folder's visible entries and no branch

### Requirement: Project words can be turned off
The popup SHALL offer "Use project words", on by default. When it is off, the mod SHALL send no hints and SHALL
NOT read the folder or run git.

#### Scenario: Off
- **GIVEN** "Use project words" is off
- **WHEN** the person starts a dictation
- **THEN** the start carries no hints and the mod runs no git command
