# Spec Delta

## Purpose

Earful keeps a local log without text and answers how much the person dictates, how fast, and how much time it
saves. How herdr-voice shows it is in `herdr-voice/analytics-view`.

## ADDED Requirements

### Requirement: Stats are recorded without text
When stats are on, the system SHALL record for each dictation that produced text: finish time, speaking time
(recording time minus paused time), word count of the inserted or kept text, processing time (from finish to text
ready) and outcome. Records SHALL NOT contain transcript text, target names or audio.

#### Scenario: Record written
- **WHEN** a 60 second dictation of 150 words is inserted after 1.5 s of processing
- **THEN** a stats record holds speaking time 60 s, 150 words, processing 1.5 s, outcome `inserted`, and no text

### Requirement: Dictation time
The system SHALL return total speaking time per day for the last 30 days, per week for the last 12 weeks, and per
month for the last 12 months.

#### Scenario: Week range
- **GIVEN** the person dictated 20 minutes on Monday and 40 minutes on Wednesday this week
- **WHEN** a client queries stats for the week range
- **THEN** this week's bucket holds 60 minutes of speaking time

### Requirement: Words per minute
The system SHALL return words per minute for the chosen range as total words divided by total speaking minutes.

#### Scenario: Two dictations
- **GIVEN** dictations of 150 words in 1 minute and 90 words in 1 minute
- **THEN** words per minute is 120

### Requirement: Time saved
The system SHALL estimate time saved for the chosen range as the time to type the words at the person's typing
speed, minus speaking time and processing time, counting only dictations that were inserted or copied. The
typing speed SHALL default to 40 words per minute and be settable. The result SHALL include the typing speed it
used, and a negative result SHALL stay negative.

#### Scenario: Estimate
- **GIVEN** typing speed 40 wpm and one inserted dictation of 200 words with 80 s speaking and 4 s processing
- **THEN** time saved is 5 min 0 s − 1 min 24 s = 3 min 36 s

### Requirement: Retention and control
The system SHALL keep stats for 12 months, SHALL clear them or stop recording them when a client asks, and SHALL keep them
when history is cleared.

#### Scenario: Turn stats off
- **WHEN** a client turns stats off
- **THEN** no new records are written and existing records stay until cleared or older than 12 months

#### Scenario: Clear history only
- **WHEN** a client clears the history
- **THEN** a stats query returns the same totals as before
