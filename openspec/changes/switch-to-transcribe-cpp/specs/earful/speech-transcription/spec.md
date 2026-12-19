# Spec Delta

## MODIFIED Requirements

### Requirement: Language
The system SHALL transcribe in a configured language, or detect the language when set to automatic.
English-only models SHALL always transcribe English. The language SHALL be `auto` or an ISO 639-1 code of a
language Whisper knows; a full name such as `english` SHALL be refused.

#### Scenario: Fixed language
- **GIVEN** the language is set to Spanish and a multilingual model is selected
- **WHEN** the person dictates in Spanish
- **THEN** the text is transcribed as Spanish, not translated

#### Scenario: A language name instead of a code
- **WHEN** a client sets the language to `english`
- **THEN** the request fails with `invalid_config`, naming `language`, and the language stays as it was
