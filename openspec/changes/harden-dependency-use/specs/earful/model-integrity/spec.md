# Spec Delta

## Purpose

Checking a model file before whisper.cpp reads it, and keeping Earful away from the unsound parts of its bindings.

## ADDED Requirements

### Requirement: A model is checked before it is loaded
The system SHALL check a Whisper model's SHA-256 and the voice activity model's against the catalogue before
whisper.cpp loads them, on the path a dictation takes to the file, once per file identity (device, inode, size and
times). It SHALL hash only on blocking threads, never on the async runtime's threads. A model that does not match
SHALL count as not installed: the dictation ends with `error_model`, the state needs a model, and `models.list`
reports it with `installed: false`.

#### Scenario: The model file changed after its install
- **GIVEN** an installed model whose bytes were changed but whose size was kept
- **WHEN** a dictation starts
- **THEN** whisper.cpp does not load it, the dictation ends with `error_model`, the state needs a model, and
  `models.list` reports the model as not installed

#### Scenario: The same file twice
- **GIVEN** a model that was checked and has not changed
- **WHEN** another dictation starts
- **THEN** the file is not hashed again

#### Scenario: The status right after a boot
- **GIVEN** a service that has just started and an installed model not yet checked
- **WHEN** a client asks for `dictation.status`
- **THEN** the reply does not wait for a hash

### Requirement: Only the checked file is loaded
The transcriber SHALL load only the model file that was checked: a file whose identity changed since its check
SHALL NOT be loaded, whichever load it is (the first, a reload, or the voice activity model's).

#### Scenario: The model file changes during a dictation
- **GIVEN** a dictation that started with a checked model
- **WHEN** the file is rewritten before the transcriber loads it
- **THEN** the transcriber refuses to load it and the dictation ends with `error_model`

### Requirement: What is reported before a model is checked
A file of the right size that has not been checked yet SHALL count as installed. When a check fails, the state SHALL
change to need `model` and subscribers SHALL be told. A `models.list` result is a snapshot: one taken before the
check keeps showing the model as installed.

#### Scenario: The warm-up finds a changed file
- **GIVEN** a client subscribed to state updates, and an installed model whose bytes were changed but whose size
  was kept
- **WHEN** the service starts and its warm-up checks the model
- **THEN** the client receives a state with `needs: ["model"]` without asking

### Requirement: Unsound binding functions are not used
Earful's code SHALL NOT call the whisper-rs functions known to be unsound and unused; a lint check SHALL fail when
it does, except in the one wrapper that makes the abort callback sound.

#### Scenario: A change calls `WhisperContext::tokenize`
- **WHEN** the lint check runs
- **THEN** it fails naming the banned function

### Requirement: whisper.cpp with the known loader fixes
Earful SHALL build whisper.cpp 1.9.6 or later, checked against its release tag, by 2027-03-31 or before 0.2.0,
whichever comes first.

#### Scenario: The bundled sources
- **WHEN** the whisper.cpp sources Earful builds are compared with their release tag
- **THEN** they match it byte for byte, and the tag is v1.9.6 or later
