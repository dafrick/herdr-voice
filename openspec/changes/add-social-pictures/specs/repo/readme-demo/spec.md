# Spec Delta

## ADDED Requirements

### Requirement: Social pictures
A module MAY have pictures for social posts, made by a journey like its other pictures, with a header that names
it and says where to get it. herdr-voice SHALL have an animated GIF for posts and a still of 1280 x 640 for GitHub's
social preview, both from its preview journey.

#### Scenario: The social pictures
- **GIVEN** herdr-voice's preview journey
- **WHEN** a contributor runs `just journey-run preview`
- **THEN** `modules/herdr-voice/docs/social.gif` is a looping GIF of the gallery card's animation under the header
  "herdr-voice", "local dictation for Herdr on Linux", "herdr.dev/mods · github.com/dafrick/herdr-voice", its first
  frame the dictated text with the check
- **AND** `modules/herdr-voice/docs/social-preview.png` is that frame with the header, 1280 x 640
- **AND** `modules/herdr-voice/preview.png` is unchanged
