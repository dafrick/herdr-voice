# Spec Delta

## ADDED Requirements

### Requirement: Board pictures
A journey's picture MAY be a board: parts of several steps' screenshots placed on a canvas, joined by arrows drawn
as if by hand in red, each with a handwritten label. A board SHALL be a static PNG that every run draws the same,
checked by `journey-check` like a still.

#### Scenario: A board from three steps
- **GIVEN** a journey whose board picture has panels from three steps and two labelled arrows
- **WHEN** the journey runs
- **THEN** the picture is a static PNG of its width showing each panel where it is placed, and the arrows and their
  labels between them

### Requirement: Three-step gallery card
herdr-voice's gallery card SHALL be a board from its preview journey, a static PNG of 960 x 600 in herdr's dark
theme: a header with the mod's name and tagline; three real states of the mic left to right, idle, recording with
its meter showing speech, and done with the check mark, joined by arrows labelled "hit record" and "stop"; and the
dictated text. Its text SHALL be legible at the size the gallery shows cards.

#### Scenario: The gallery card
- **GIVEN** herdr-voice's preview journey
- **WHEN** a contributor runs `just journey-run preview`
- **THEN** `modules/herdr-voice/preview.png` is a static PNG (no `acTL` chunk) of 960 x 600 with "herdr-voice" and
  "Security-minded local dictation for Herdr on Linux" at the top, then the idle mic, an arrow labelled "hit
  record", the recording control with its meter up, an arrow labelled "stop", and the check mark, and "Talk to your
  agent, right in Herdr." in the prompt under them

### Requirement: The mod's tagline
The mod's tagline SHALL be "Security-minded local dictation for Herdr on Linux", in the gallery card's title
(`modules/herdr-voice/RECIPE.md`'s heading, "herdr-voice: security-minded local dictation for Herdr on Linux"), on
the card and on the social pictures. No title, card or social picture SHALL call the mod "secure".

#### Scenario: The card's title
- **GIVEN** the mod's `RECIPE.md`
- **WHEN** the unit tests run
- **THEN** its heading is "herdr-voice: security-minded local dictation for Herdr on Linux"

#### Scenario: The social pictures
- **GIVEN** herdr-voice's preview journey
- **WHEN** a contributor runs `just journey-run preview`
- **THEN** the header of `docs/social.gif` and `docs/social-preview.png` reads "herdr-voice", "Security-minded local
  dictation for Herdr on Linux", "herdr.dev/mods · github.com/dafrick/herdr-voice"
