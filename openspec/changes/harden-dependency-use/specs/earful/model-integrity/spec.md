# Spec Delta

## Purpose

Checking a model file before whisper.cpp reads it, and keeping Earful away from the unsound parts of its bindings.

## ADDED Requirements

### Requirement: A model is checked before it is loaded
The system SHALL check the selected Whisper model's SHA-256 against the catalogue before whisper.cpp loads it,
once per file identity (device, inode, size and times). A model that does not match SHALL count as not installed.

#### Scenario: The model file changed after its install
- **GIVEN** an installed model whose bytes were changed but whose size was kept
- **WHEN** a dictation starts
- **THEN** whisper.cpp does not load it, the state needs a model, and the dictation ends with `error_model`

#### Scenario: The same file twice
- **GIVEN** a model that was checked and has not changed
- **WHEN** another dictation starts
- **THEN** the file is not hashed again

### Requirement: Unsound binding functions are not used
Earful's code SHALL NOT call the whisper-rs functions known to be unsound and unused; a lint check SHALL fail when
it does, except in the one wrapper that makes the abort callback sound.

#### Scenario: A change calls `WhisperContext::tokenize`
- **WHEN** the lint check runs
- **THEN** it fails naming the banned function

### Requirement: whisper.cpp with the known loader fixes
Earful SHALL build whisper.cpp 1.9.6 or later, checked against its release tag.

#### Scenario: The bundled sources
- **WHEN** the whisper.cpp sources Earful builds are compared with their release tag
- **THEN** they match it byte for byte, and the tag is v1.9.6 or later
