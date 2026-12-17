# repo/readme-demo Specification

## Purpose
How a module's README demo is made: generated from a journey, so it shows the product as it is.

## Requirements

### Requirement: README demo from a journey
A module MAY have one demo journey with one path. The journey runner SHALL write that path as an animated GIF to
the module's `docs/demo.gif`, with frames taken inside steps and a time per frame, and `journey-check` SHALL fail
when that GIF is out of date, missing or left over.

#### Scenario: Demo GIF from the journey
- **GIVEN** herdr-voice's demo journey
- **WHEN** a contributor runs `just journey-run`
- **THEN** `modules/herdr-voice/docs/demo.gif` shows the path from pressing the key to sending the edited text

#### Scenario: Stale demo
- **GIVEN** the demo journey changed but `docs/demo.gif` was not regenerated
- **WHEN** `just check` runs
- **THEN** `journey-check` fails and names `docs/demo.gif`

#### Scenario: Reruns change nothing
- **GIVEN** a committed demo GIF
- **WHEN** a contributor runs `just journey-run` three times in a row
- **THEN** no file changes
