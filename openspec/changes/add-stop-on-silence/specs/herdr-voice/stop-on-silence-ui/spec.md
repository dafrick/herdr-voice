# Spec Delta

## Purpose

How herdr-voice lets the person turn on stop on quiet and tells them why a dictation ended.

## ADDED Requirements

### Requirement: Stop on quiet setting
The popup SHALL offer "Stop when quiet for" with Off, 1.5, 2, 3, 5 and 8 seconds, showing Off until the person
changes it. The toggle key and ■ SHALL still finish a dictation at any time.

#### Scenario: Turn it on
- **GIVEN** the popup is open
- **WHEN** the person picks 2 seconds under "Stop when quiet for"
- **THEN** the next dictation finishes 2 seconds after the person stops talking

#### Scenario: Default
- **GIVEN** a fresh install
- **THEN** "Stop when quiet for" reads Off

### Requirement: Why it stopped
The mod SHALL say "Stopped after quiet" in the control's result notification when the outcome carries
`stopped_quiet`.

#### Scenario: Stopped on quiet
- **GIVEN** a dictation the mod started stops on quiet and its text is inserted
- **THEN** the control's notification says "Stopped after quiet"
