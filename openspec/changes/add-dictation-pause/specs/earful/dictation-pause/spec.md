# Spec Delta

## Purpose

A dictation pauses by itself when the person goes quiet and resumes when they speak, without losing audio and
without counting the quiet against the recording limit.

## ADDED Requirements

### Requirement: Quiet pauses the dictation
The system SHALL put a recording dictation into `paused` after a configurable number of seconds without speech
(default 3, 0 turns it off). While paused the microphone SHALL stay open, quiet audio SHALL NOT be kept, and the
recording limit SHALL NOT advance. The quiet time SHALL count from the end of the most recent detected speech;
before the first speech of a dictation it SHALL NOT count, so a dictation never pauses before the person has
spoken.

#### Scenario: Going quiet
- **GIVEN** the setting is 3 seconds and a dictation is recording
- **WHEN** the person is quiet for 3 seconds
- **THEN** the dictation is `paused` and the microphone is still open

#### Scenario: Quiet before the first word
- **GIVEN** the setting is 3 seconds
- **WHEN** a dictation starts and the person is quiet for 5 seconds before speaking
- **THEN** the dictation stays `recording` until the first speech, and pauses only 3 seconds after speech ends

#### Scenario: Limit does not run while paused
- **GIVEN** a 5 minute limit, 2 minutes of speech, then 10 minutes of quiet
- **THEN** 3 minutes of recording remain

#### Scenario: Turned off
- **GIVEN** the setting is 0
- **WHEN** the person is quiet for a minute while recording
- **THEN** the dictation stays `recording` and the quiet counts against the limit

### Requirement: Speech resumes the dictation
The system SHALL return a paused dictation to `recording` as soon as speech is detected, and SHALL keep the second
of audio before the detected speech so the start of the first word is not lost. There SHALL be no button, command
or protocol method to pause or resume.

#### Scenario: Speaking again
- **GIVEN** a dictation is paused
- **WHEN** the person says "and also check the tests"
- **THEN** the dictation is `recording` within 300 ms and the transcript contains "and also check the tests"

#### Scenario: Finish while paused
- **GIVEN** a dictation is paused after 40 seconds of speech
- **WHEN** a client requests finish
- **THEN** the 40 seconds are transcribed and delivered to the start target

### Requirement: Pause has a limit
The system SHALL end a dictation that has stayed paused longer than a configurable time (default 10 minutes): it
SHALL transcribe what was kept and keep it as the last result without delivering it, with outcome
`kept_paused_timeout`, so a forgotten dictation never holds the microphone or the service.

#### Scenario: Forgotten pause
- **GIVEN** a dictation has been paused for 10 minutes
- **THEN** it ends with outcome `kept_paused_timeout`, nothing is delivered and the text is the last result
