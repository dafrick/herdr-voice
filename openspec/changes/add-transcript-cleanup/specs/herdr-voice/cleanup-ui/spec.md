# Spec Delta

## Purpose

How herdr-voice shows transcript cleanup: the cleaning state, skipped cleanups, remote cleanup and the original
text.

## ADDED Requirements

### Requirement: Cleaning shown in the control
The mod SHALL show the `cleaning` state in the control's small size as "Cleaning up", with × still cancelling.

#### Scenario: Cleaning
- **WHEN** a dictation the mod started is `cleaning`
- **THEN** the control reads "Cleaning up" and × cancels it

### Requirement: Skipped cleanup shown
The mod SHALL show a note in the popup when a result carries `cleanup_skipped`, saying why.

#### Scenario: Timeout
- **GIVEN** a result with `cleanup_skipped` and reason `timeout`
- **THEN** the popup shows "Cleanup skipped: took too long"

### Requirement: Remote cleanup shown
The mod SHALL show in the control and the popup when cleanup is set to a remote provider, and mark results that
were cleaned remotely.

#### Scenario: Remote result
- **GIVEN** a result marked as cleaned remotely
- **THEN** the popup marks it as cleaned remotely

### Requirement: Cleanup model missing
The popup SHALL offer to download the cleanup model when Earful lists it as needed.

#### Scenario: No cleanup model
- **GIVEN** cleanup is on with the local provider and no cleanup model is installed
- **WHEN** the person opens the popup
- **THEN** it offers to download the model

### Requirement: Copy original
The popup SHALL offer "Copy original" for a last result that was cleaned.

#### Scenario: Copy original
- **WHEN** the person clicks "Copy original" in the popup
- **THEN** the text before cleanup (after replacement rules) is on the clipboard
