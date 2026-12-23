# Spec Delta

## Purpose

An optional stop: a dictation finishes by itself when the person stops talking. How herdr-voice offers it is in
`herdr-voice/stop-on-silence-ui`.

## ADDED Requirements

### Requirement: Stop on quiet is optional and off by default
The system SHALL offer a setting for the seconds of quiet after which a recording dictation finishes by itself.
It SHALL be 0 (off) by default, and SHALL accept 0 or a value from 1 to 60 seconds; any other value SHALL be
rejected with `invalid_config`.

#### Scenario: Off by default
- **GIVEN** the setting was never changed
- **WHEN** the person says a sentence and is then quiet for a minute
- **THEN** the dictation is still recording

#### Scenario: Out of range
- **WHEN** a client sets the stop time to 90 seconds
- **THEN** the request fails with `invalid_config` naming `stop_after_quiet_s`

### Requirement: Quiet after speech finishes the dictation
When the setting is on, the system SHALL finish a dictation once no speech has been detected for the set time
after the last speech, and SHALL deliver the text to the start target as a finish without send would, with note
`stopped_quiet`. It SHALL NOT press Enter, whatever the send setting. Quiet before the first speech SHALL NOT
count.

#### Scenario: Stop after a sentence
- **GIVEN** the stop time is 2 seconds and a dictation is recording in a Claude Code pane
- **WHEN** the person says "run the tests" and is quiet for 2 seconds
- **THEN** the dictation finishes, "run the tests" is inserted without Enter, and the outcome carries
  `stopped_quiet`

#### Scenario: Slow start
- **GIVEN** the stop time is 2 seconds
- **WHEN** the person is quiet for 5 seconds after the start and then speaks
- **THEN** the dictation is still recording while they speak

#### Scenario: Send is the default
- **GIVEN** send is the default and the stop time is 2 seconds
- **WHEN** a dictation stops on quiet
- **THEN** the text is inserted and Enter is not pressed

### Requirement: Pause and stop share one quiet clock
When dictation pause is also available, the system SHALL measure both from the last speech: the dictation SHALL
pause at the pause time and finish at the stop time. A stop time at or below the pause time SHALL finish the
dictation without pausing. Speech SHALL reset the clock for both.

#### Scenario: Pause, then stop
- **GIVEN** pause after 3 seconds and stop after 8 seconds
- **WHEN** the person speaks and is then quiet for 8 seconds
- **THEN** the dictation pauses after 3 seconds and finishes after 8, delivering the text

#### Scenario: Resume before the stop
- **GIVEN** pause after 3 seconds and stop after 8 seconds
- **WHEN** the person is quiet for 5 seconds and speaks again
- **THEN** the dictation resumes recording and does not finish

#### Scenario: Stop shorter than pause
- **GIVEN** pause after 3 seconds and stop after 2 seconds
- **WHEN** the person speaks and is then quiet
- **THEN** the dictation finishes after 2 seconds and never shows paused
