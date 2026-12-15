# Spec Delta

## Purpose

How the herdr-voice control shows a paused dictation and what the person can do with it.

## ADDED Requirements

### Requirement: Paused control
The mod SHALL show a paused dictation in the control's small size with a pause icon and "Speak to resume", and
SHALL reveal × and ■ on hover. The width SHALL animate between the expanded and small sizes.

#### Scenario: Paused display
- **GIVEN** a dictation is paused
- **THEN** the control is small and reads "Speak to resume"

#### Scenario: Finish while paused
- **GIVEN** a dictation is paused
- **WHEN** the person presses the toggle key or hovers and clicks ■
- **THEN** the mod requests finish and the control shows the dictation transcribing

### Requirement: Paused too long
The mod SHALL tell the person when a dictation ended because it stayed paused too long, and that the text was kept.

#### Scenario: Forgotten pause
- **GIVEN** a dictation the mod started ends with outcome `kept_paused_timeout`
- **THEN** the control says "Paused too long · text kept"
