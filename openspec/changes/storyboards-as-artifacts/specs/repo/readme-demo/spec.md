# Spec Delta

## MODIFIED Requirements

### Requirement: README demo from a journey
A module MAY have one demo journey with one path. The journey runner SHALL write that path as an animated GIF to
the module's `docs/demo.gif`, with frames taken inside steps and a time per frame. The GIF SHALL be committed; its
frames SHALL NOT. Whenever the demo journey runs, `journey-check` SHALL fail when the GIF is missing or left over, or
when a frame differs from the committed GIF's beyond the screenshot tolerance or the frames or their times differ.

#### Scenario: Demo GIF from the journey
- **GIVEN** herdr-voice's demo journey
- **WHEN** a contributor runs `just journey-run demo`
- **THEN** `modules/herdr-voice/docs/demo.gif` shows the path from pressing the key to sending the edited text

#### Scenario: Stale demo
- **GIVEN** a change to the mic that changes how the demo looks, without regenerating `docs/demo.gif`
- **WHEN** `just check` runs
- **THEN** `journey-check` fails and names `docs/demo.gif`

#### Scenario: Reruns change nothing
- **GIVEN** a committed demo GIF
- **WHEN** a contributor runs `just journey-run demo` three times in a row, on this machine or another
- **THEN** no file changes
