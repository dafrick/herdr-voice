# Spec Delta

## Purpose

Allows a submit after delivery when the person asked for it.

## MODIFIED Requirements

### Requirement: Text is never submitted
The system SHALL insert dictated text without pressing Enter or any other submit key, unless the dictation was
finished with send, in which case it SHALL press Enter once, after the whole text has been delivered. It SHALL NOT
use any other herdr or herdr-core operation that submits.

#### Scenario: Agent input box
- **GIVEN** the target terminal runs a coding agent waiting for input
- **WHEN** a dictation finished without send is inserted
- **THEN** the text appears in the agent's input and the agent has not received a message

#### Scenario: Finished with send
- **GIVEN** the target terminal runs a coding agent waiting for input
- **WHEN** a dictation finished with send is delivered
- **THEN** the agent receives the text as one message
