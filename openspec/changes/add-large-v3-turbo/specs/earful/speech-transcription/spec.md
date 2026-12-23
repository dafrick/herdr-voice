## ADDED Requirements

### Requirement: Large turbo model
The system SHALL offer Whisper `large-v3-turbo` as a multilingual model, from the same source, pinned commit and
`.bin` format as the other Whisper models, with its download size and SHA-256 in the catalogue. It SHALL NOT be the
default.

#### Scenario: Listed with its size
- **WHEN** a client lists the models
- **THEN** `large-v3-turbo` is listed after `medium.en`, multilingual, with its download size of 1,624,555,275 bytes

#### Scenario: Installed and used
- **GIVEN** `large-v3-turbo` is installed and selected
- **WHEN** the person dictates in English or another language
- **THEN** the text comes from `large-v3-turbo`, after its SHA-256 check
