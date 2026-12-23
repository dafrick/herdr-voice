# Proposal

## Why

The gallery card, `modules/herdr-voice/preview.png`, shows only the end of a dictation: the prompt's text and the
check mark. At card size that reads poorly: nothing says what the mod is, and the one state does not show what you
do. The owner also wants the mod's tagline to say it is security-minded, everywhere it appears.

## What Changes

- **A board picture.** A journey's picture can be a `board`: parts of several steps' screenshots placed on a canvas
  of its own, joined by arrows drawn as if by hand with the red pen of the ring, each with a handwritten label. The
  labels are in Excalifont (OFL-1.1), pinned in the dev shell like the other journey fonts.
- **The card** becomes a board, 960 x 600 and still static: a header with "herdr-voice" and the tagline, then three
  real states of the mic left to right, idle, recording with its meter showing speech, and done with the check mark,
  joined by arrows labelled "hit record" and "stop", and the dictated text, "Talk to your agent, right in Herdr.",
  under them.
- **The tagline** is "Security-minded local dictation for Herdr on Linux": the card's title on herdr.dev/mods
  ("herdr-voice: security-minded local dictation for Herdr on Linux"), the card, and the header of
  `docs/social.gif` and `docs/social-preview.png`. It never says "secure".

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `repo/readme-demo`: board pictures, the three-step gallery card and the tagline.

## Impact

`scripts/journeys/` (options, output, reporter), the preview journey, the dev shell (the hand font), the mod's
`RECIPE.md`, `preview.png`, social pictures and change log, the journeys README. The card and its title reach
herdr.dev/mods with the next mod release; this change releases nothing.
