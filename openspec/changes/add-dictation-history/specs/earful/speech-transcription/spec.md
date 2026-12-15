# Spec Delta

## MODIFIED Requirements

### Requirement: Audio and transcripts stay private
The system SHALL keep recorded audio only in memory or private (0600) runtime storage, delete it when the
dictation ends, and SHALL NOT write audio or transcript text to logs. Transcript text SHALL be stored only in the
last result and, when history is on, in the history store, both readable only by the user (0600 files in a 0700
folder). The history store SHALL be encrypted at rest.

#### Scenario: After a dictation
- **WHEN** a dictation ends in any outcome
- **THEN** no audio file from it remains on disk and no log line contains its text

#### Scenario: History file permissions
- **GIVEN** history is on
- **WHEN** an entry is written
- **THEN** the history file has mode 0600 and its folder 0700

#### Scenario: History is unreadable without the key
- **GIVEN** history is on and holds entries
- **WHEN** someone reads the history files without the key
- **THEN** no transcript text can be recovered from them
