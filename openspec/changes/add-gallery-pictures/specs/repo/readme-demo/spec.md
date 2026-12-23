# Spec Delta

## ADDED Requirements

### Requirement: Module pictures from journeys
A journey MAY list pictures it writes to its module folder: an animated GIF, an animated PNG or a still, each from
its path's screenshots, with an optional crop, canvas, width, ring around a box and drawn pointer. Every picture
SHALL be committed. Whenever its journey runs, `journey-check` SHALL fail when a picture is missing, differs from
the committed one beyond the screenshot tolerance, or (when every path ran) a file in the module's `docs/` is no
journey's picture.

#### Scenario: The gallery card
- **GIVEN** herdr-voice's preview journey
- **WHEN** a contributor runs `just journey-run preview`
- **THEN** `modules/herdr-voice/preview.png` is a static PNG (no `acTL` chunk) of 960 x 600 showing the mic's
  states, ending done, with the dictated text in the prompt and the check mark (its layout: "Three-step gallery card")
- **AND** `modules/herdr-voice/docs/card-animation.png` is an animated PNG of 16:10 of the same: idle, clicked,
  recording with its bars moving and the cursor blinking, stopped, Transcribing, and done, its first frame that end

#### Scenario: Where the mic sits
- **GIVEN** herdr-voice's demo journey
- **WHEN** it runs
- **THEN** `modules/herdr-voice/docs/layout.png` shows the whole window with a red ring around the mic, and no
  test harness text

#### Scenario: Stale picture
- **GIVEN** a change to the settings popup's look, without regenerating `docs/settings.png`
- **WHEN** `just check` runs
- **THEN** `journey-check` fails and names `docs/settings.png`
