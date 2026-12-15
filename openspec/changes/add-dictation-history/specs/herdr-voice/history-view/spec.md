# Spec Delta

## Purpose

How herdr-voice shows Earful's dictation history in its popup and what the person can do with an entry.

## ADDED Requirements

### Requirement: History view
The mod SHALL show history in the popup, newest first and grouped by day, with each entry's time, target,
duration and the start of its text. A filter box SHALL narrow the list to entries containing the typed words.

#### Scenario: Filter
- **GIVEN** 40 entries, 2 of which mention "migration"
- **WHEN** the person types "migration" in the filter box
- **THEN** only those 2 entries are listed

### Requirement: Closed panes
The mod SHALL show "pane closed" after the target of an entry whose pane no longer exists, and Insert SHALL then go
to the focused terminal only.

#### Scenario: Pane closed
- **GIVEN** the entry's pane was closed since
- **THEN** its target reads "api · claude · pane closed"

### Requirement: Show changes
For an entry that was cleaned up, the mod SHALL let the person switch between the cleaned text and a word diff
against the original, with removed words struck through and added words highlighted.

#### Scenario: Show changes
- **GIVEN** an entry whose original was "um so I think we should uh retry the the request"
- **WHEN** the person clicks "Show changes"
- **THEN** "um", "uh" and the second "the" are struck through and the rest is shown unchanged

#### Scenario: Not cleaned
- **GIVEN** an entry that was not cleaned up
- **THEN** no "Show changes" control is shown

### Requirement: Entry actions
Each entry SHALL offer Copy, Copy original (when there is one), Insert into the focused terminal and Delete.

#### Scenario: Insert into another pane
- **GIVEN** the person has focused a different terminal than the entry's target
- **WHEN** they click Insert on the entry
- **THEN** the text is inserted into the focused terminal and not submitted

### Requirement: Locked history and turning it off
The mod SHALL ask for the passphrase when Earful reports history as locked, and SHALL ask for confirmation before
turning history off.

#### Scenario: Locked
- **GIVEN** passphrase mode and history locked
- **WHEN** the person opens history
- **THEN** the mod asks for the passphrase and then shows the list

#### Scenario: Turning it off
- **WHEN** the person sets history to off
- **THEN** the mod asks for confirmation before Earful deletes the history
