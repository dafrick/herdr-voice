# Spec Delta

## Purpose

Earful transcribes while the person speaks, so the text is ready almost as soon as they stop. The text is still
delivered once, at the stop.

## ADDED Requirements

### Requirement: Text is ready at the stop
With chunked transcription on, the system SHALL transcribe the recording in chunks while it records, so that after
a finish only the audio since the last chunk remains to be transcribed. The wait from finish to result SHALL NOT
grow with the length of the dictation while the worker keeps up.

#### Scenario: Long dictation
- **GIVEN** chunked transcription is on and a dictation with natural pauses has recorded for 2 minutes
- **WHEN** a client requests finish
- **THEN** only the last chunk is transcribed after the finish

#### Scenario: Turned off
- **GIVEN** chunked transcription is off
- **WHEN** a client finishes a 2 minute dictation
- **THEN** the whole recording is transcribed after the finish, as without this change

### Requirement: Text is delivered once
The system SHALL deliver a chunked dictation's text only once, at the end, exactly as for a whole recording. It
SHALL NOT send partial text to any client, terminal or clipboard while recording, and a cancel SHALL discard
every chunk's text.

#### Scenario: Nothing while speaking
- **GIVEN** a chunked dictation has closed three chunks
- **THEN** the target terminal has received nothing and no client has received text

#### Scenario: Cancel after chunks
- **GIVEN** a chunked dictation has transcribed two chunks
- **WHEN** a client cancels it
- **THEN** nothing is delivered or kept

### Requirement: Joins lose and double no words
The system SHALL cut chunks only where the voice activity model finds quiet, unless 29.5 seconds pass with none,
and SHALL join chunk texts so that no word is doubled or dropped where chunks meet.

#### Scenario: Sentence across a cut
- **GIVEN** a dictation with a pause between "check the tests" and "then fix the lint"
- **WHEN** it is cut at that pause
- **THEN** the result reads "check the tests then fix the lint" with each word once

#### Scenario: No pause for 40 seconds
- **GIVEN** 40 seconds read aloud with no pause
- **THEN** the result holds each spoken word once

### Requirement: Memory is bounded
The system SHALL hold at most about 6 MB of raw audio for a chunked dictation of any length, and SHALL drop a
chunk's audio once its text is final. Audio SHALL NOT be written to disk.

#### Scenario: Ten minutes
- **GIVEN** a chunked dictation records for 10 minutes
- **THEN** the raw audio held never exceeds about 6 MB
