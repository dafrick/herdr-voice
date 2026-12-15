# Spec Delta

## Purpose

Lets one dictation record while earlier ones are processed.

## MODIFIED Requirements

### Requirement: Only one dictation at a time
The system SHALL let at most one dictation per user record at a time, across all clients, and SHALL let up to a
configured number (default 3) of finished dictations be processed meanwhile. A start request while one is
recording, or while the queue is full, SHALL be rejected with error `busy`, naming the owner of the recording or
the reason `queue_full`. Any client of the same user SHALL be able to finish or cancel any session.

#### Scenario: Start while the last one is transcribing
- **GIVEN** a dictation is `transcribing`
- **WHEN** a start is requested
- **THEN** a new session starts recording and the first keeps transcribing

#### Scenario: Another app is recording
- **GIVEN** T3 Code started a dictation that is recording
- **WHEN** the herdr-voice mod requests a start
- **THEN** the request fails with `busy` and names T3 Code as the owner
