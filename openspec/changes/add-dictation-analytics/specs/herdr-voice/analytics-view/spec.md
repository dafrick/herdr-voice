# Spec Delta

## Purpose

How herdr-voice shows Earful's dictation stats in its popup.

## ADDED Requirements

### Requirement: Analytics view
The mod SHALL show the analytics in the popup with a range switch (day, week, month), a bar chart of speaking
time per period, and the totals for words per minute and time saved. It SHALL load the numbers when the view opens
and SHALL NOT refresh them on a timer.

#### Scenario: Open the view
- **WHEN** the person opens Analytics
- **THEN** Earful is asked once and the chart and numbers for the last range are shown

### Requirement: Time saved is an estimate
The view SHALL label time saved as an estimate, show the typing speed it used, show a negative result as negative,
and show times in minutes or hours as fits.

#### Scenario: Week shown
- **GIVEN** Earful reports 60 minutes of speaking time for this week
- **WHEN** the person picks the week range
- **THEN** this week shows 1 h 0 min

### Requirement: Stats settings
The popup SHALL let the person turn stats off and clear them.

#### Scenario: Clear stats
- **WHEN** the person clicks "Clear stats" and confirms
- **THEN** the mod asks Earful to clear them and the view shows no data
