## ADDED Requirements

### Requirement: Large turbo model
The system SHALL offer Whisper `large-v3-turbo` as a multilingual model, from the same source, pinned commit and
`.bin` format as the other Whisper models, with its download size and SHA-256 in the catalogue. It SHALL NOT be the
default. It SHALL always run on the CPU, whatever the `backend` setting, and `models.list` SHALL mark it `cpu_only`.

#### Scenario: Listed with its size
- **WHEN** a client lists the models
- **THEN** `large-v3-turbo` is listed after `medium.en`, multilingual, with its download size of 1,624,555,275 bytes

#### Scenario: Installed and used
- **GIVEN** `large-v3-turbo` is installed and selected
- **WHEN** the person dictates in English or another language
- **THEN** the text comes from `large-v3-turbo`, after its SHA-256 check

#### Scenario: On the CPU though a GPU is there
- **GIVEN** `backend` is `auto` or `gpu` and Earful has a usable GPU
- **WHEN** a dictation uses `large-v3-turbo`
- **THEN** the model loads on the CPU, Earful logs that it runs on the CPU only, and the text is right
