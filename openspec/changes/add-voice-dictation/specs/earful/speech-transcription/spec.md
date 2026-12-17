# Spec Delta

## Purpose

Defines how recorded speech becomes text on the person's own machine with OpenAI's open Whisper
models, including model setup, language, vocabulary hints and what is never stored or sent.

## ADDED Requirements

### Requirement: Transcription is local
The system SHALL transcribe speech on the local machine with a Whisper model. It SHALL NOT send audio
or transcripts over the network.

#### Scenario: Offline dictation
- **GIVEN** a model is installed and the machine has no network
- **WHEN** the person dictates
- **THEN** the text is transcribed and inserted as usual

### Requirement: Model installation
The system SHALL install a Whisper model on request: download it once from its published source,
verify it against a known checksum, and store it in the user's data folder. A model that fails
verification SHALL NOT be used.

#### Scenario: First setup
- **GIVEN** no model is installed
- **WHEN** a client asks to install a model
- **THEN** the model is downloaded with progress events, verified and selected

#### Scenario: Corrupt download
- **GIVEN** a downloaded model does not match its checksum
- **THEN** the file is deleted, the install request fails with the reason and no model is selected

#### Scenario: Damaged installed model
- **GIVEN** an installed model's file no longer matches its checksum
- **WHEN** a client asks to install that model
- **THEN** it is downloaded again, verified and selected

### Requirement: Model downloads through a proxy
Model downloads SHALL go through the first HTTP CONNECT proxy the environment names (`ALL_PROXY`, then
`HTTPS_PROXY`, then `HTTP_PROXY`, minus `NO_PROXY`), with the same HTTPS and host checks for every URL and redirect.
A SOCKS proxy SHALL be skipped, and SHALL fail the download when it is the only one, never bypassed. The service
SHALL log the proxy's host and port when it uses one, never its credentials.

#### Scenario: Download through a proxy
- **GIVEN** `HTTPS_PROXY` names an HTTP proxy with a user name and password
- **WHEN** a client asks to install a model
- **THEN** the download goes through that proxy, the service logs the proxy's host and port without the
  credentials, and a redirect to a host other than Hugging Face's, or to plain HTTP, still fails the install

#### Scenario: Only a SOCKS proxy
- **GIVEN** `ALL_PROXY` names a SOCKS proxy and no other proxy variable is set
- **WHEN** a client asks to install a model
- **THEN** the install fails, naming `ALL_PROXY` and SOCKS, and nothing is downloaded directly

### Requirement: Model choice
The system SHALL offer at least the `tiny`, `base`, `small` and `medium` Whisper sizes in multilingual and
English-only variants where they exist, list each one's download size, and default to `base`.

#### Scenario: Switch model
- **GIVEN** two models are installed
- **WHEN** a client selects the other one
- **THEN** the next dictation uses it, without restarting the service or any client

### Requirement: Missing model is explained
The system SHALL refuse to start a dictation when no usable model is installed, with an error saying a model
is needed.

#### Scenario: No model
- **GIVEN** no model is installed
- **WHEN** a client requests a start
- **THEN** no recording starts and the request fails with `error_model`, saying a model is needed

### Requirement: Language
The system SHALL transcribe in a configured language, or detect the language when set to automatic.
English-only models SHALL always transcribe English.

#### Scenario: Fixed language
- **GIVEN** the language is set to Spanish and a multilingual model is selected
- **WHEN** the person dictates in Spanish
- **THEN** the text is transcribed as Spanish, not translated

### Requirement: Vocabulary hints
The system SHALL accept a person-edited list of terms (at most 100 terms, 80 characters each) and use it
to bias recognition toward those spellings. Hints SHALL NOT guarantee the output.

#### Scenario: Term in the list
- **GIVEN** "PostgreSQL" is in the vocabulary list
- **WHEN** the person says "postgres Q L"
- **THEN** recognition is biased toward the spelling "PostgreSQL"

### Requirement: Replacement rules
The system SHALL apply person-defined whole-word replacements to the transcript after recognition, in a
single pass that matches case-insensitively and does not cascade. The unreplaced transcript SHALL stay
available for copying.

#### Scenario: Rule applied once
- **GIVEN** the rules `cloud code → Claude Code` and `Claude → Claude Opus`
- **WHEN** the transcript is "ask cloud code"
- **THEN** the inserted text is "ask Claude Code"

### Requirement: Audio and transcripts stay private
The system SHALL keep recorded audio only in memory or private (0600) runtime storage, delete it when the
dictation ends, and SHALL NOT write audio or transcript text to logs.

#### Scenario: After a dictation
- **WHEN** a dictation ends in any outcome
- **THEN** no audio file from it remains on disk and no log line contains its text
