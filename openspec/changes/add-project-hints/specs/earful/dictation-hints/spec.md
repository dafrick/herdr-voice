# Spec Delta

## Purpose

A client can give Earful a few words for one dictation, such as the names in the project being worked on, to
bias recognition toward their spelling. Which words herdr-voice sends is in `herdr-voice/project-hints`.

## ADDED Requirements

### Requirement: Hints on a dictation start
The system SHALL accept with a dictation start a list of at most 50 hint terms of at most 80 characters each, and
SHALL use them, together with the vocabulary, to bias that dictation's recognition. A longer list or term SHALL
be rejected with JSON-RPC "Invalid params" (-32602). Hints SHALL NOT guarantee the output.

#### Scenario: Branch name
- **GIVEN** a dictation started with the hint "chunked-joins"
- **WHEN** the person says "rebase chunked joins on main"
- **THEN** recognition is biased toward the spelling "chunked-joins"

#### Scenario: Too many
- **WHEN** a client starts a dictation with 60 hints
- **THEN** the request fails with "Invalid params" and no recording starts

### Requirement: Vocabulary comes first
The system SHALL fit hints into the room the vocabulary leaves within a fixed prompt budget, and SHALL drop hints
that do not fit, never vocabulary terms.

#### Scenario: Full vocabulary
- **GIVEN** a vocabulary that fills the prompt budget
- **WHEN** a dictation starts with hints
- **THEN** every vocabulary term is in the prompt and the hints are dropped

### Requirement: Hints are never kept
The system SHALL hold hints only for their dictation, and SHALL NOT write them to config, history, statistics or
logs, nor show them in the status.

#### Scenario: After the dictation
- **GIVEN** a dictation started with hints has ended
- **THEN** no file Earful writes and no status reply holds the hints
