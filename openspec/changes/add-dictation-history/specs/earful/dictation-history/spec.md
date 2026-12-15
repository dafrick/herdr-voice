# Spec Delta

## Purpose

Earful keeps a local, time-limited history of dictations that clients can list, copy from or deliver again. How
herdr-voice shows it is in `herdr-voice/history-view`.

## ADDED Requirements

### Requirement: Dictations are saved
When history is on, the system SHALL save each dictation that produced text, whether it was inserted, kept or
refused, with its finish time, target label (pane or agent name), recording duration, word count, outcome and
final text, plus the uncleaned text when cleanup ran. Cancelled dictations and dictations with no speech SHALL NOT
be saved.

#### Scenario: Inserted dictation
- **WHEN** a dictation is inserted into `claude`
- **THEN** a history entry exists with the text, `claude` as target and outcome `inserted`

#### Scenario: Cancelled
- **WHEN** a dictation is cancelled
- **THEN** no history entry is written

### Requirement: Locked history
Earful SHALL write history entries without needing the passphrase or keyring. In passphrase mode, reading history
SHALL need the passphrase once, sent by a client, and SHALL keep the key in memory for a configurable time
(default 15 minutes), then wipe it. A history request while locked SHALL fail with `locked`.

#### Scenario: Dictation while history is locked
- **GIVEN** passphrase mode and history locked
- **WHEN** a dictation ends
- **THEN** its entry is saved and nothing asks for the passphrase

#### Scenario: Unlock expires
- **GIVEN** history was unlocked 15 minutes ago
- **WHEN** a client lists history
- **THEN** the request fails with `locked` until a client sends the passphrase again

### Requirement: Retention
The system SHALL keep history for 30 days by default and SHALL delete older entries at least once a day while
the service runs and before listing. The setting SHALL accept 7 days, 30 days or off. Turning history off SHALL
delete the stored history.

#### Scenario: Old entry
- **GIVEN** an entry is 31 days old and retention is 30 days
- **WHEN** a dictation starts or the history is listed
- **THEN** that entry is gone from disk

#### Scenario: Turned off
- **WHEN** a client sets history to off
- **THEN** the history folder is emptied and no new entries are written

### Requirement: Listing history
The system SHALL list history entries newest first, each with its id, time, target label, duration, outcome and
text, and SHALL narrow the list to entries containing given words when asked.

#### Scenario: Filter
- **GIVEN** 40 entries, 2 of which mention "migration"
- **WHEN** a client lists history with the words "migration"
- **THEN** only those 2 entries are returned

### Requirement: Clear target labels
The system SHALL label each entry's target as the tab name and the program in the pane, for example
"api · claude", and SHALL mark an entry's target as gone when that pane no longer exists.

#### Scenario: Pane still open
- **GIVEN** an entry dictated into the Claude Code pane of the tab "api"
- **THEN** its target reads "api · claude"

#### Scenario: Pane closed
- **GIVEN** the entry's pane was closed since
- **THEN** its target reads "api · claude" and is marked as gone

### Requirement: Original text kept
When an entry was cleaned up (`add-transcript-cleanup`), the system SHALL return both the cleaned text and the
original transcript for it; an entry that was not cleaned SHALL have no original.

#### Scenario: Cleaned entry
- **GIVEN** an entry cleaned from "um so I think we should uh retry the the request"
- **WHEN** a client lists history
- **THEN** the entry carries the cleaned text and that original

#### Scenario: Not cleaned
- **GIVEN** an entry that was not cleaned up
- **THEN** it carries no original text

### Requirement: Copy and deliver from history
The system SHALL copy any entry's text, or its original when there is one, and deliver it to a target the client
names, using the base change's insertion rules (never submitted, bracketed paste for multi-line text).

#### Scenario: Copy an old entry
- **WHEN** a client asks to copy an entry from 3 days ago
- **THEN** its text is on the clipboard

#### Scenario: Deliver to another pane
- **WHEN** a client asks to deliver an entry to a terminal other than the entry's target
- **THEN** the text is inserted into that terminal and not submitted

### Requirement: Delete and clear
The system SHALL let the person delete a single entry and clear all history, removing the text from disk.

#### Scenario: Delete one
- **WHEN** the person deletes an entry
- **THEN** it no longer appears and its text is no longer in any history file
