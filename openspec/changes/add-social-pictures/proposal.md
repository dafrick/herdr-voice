# Proposal

## Why

The owner wants to post herdr-voice on Discord, X and as the repository's GitHub social preview. The gallery card,
`preview.png`, does not say what the mod is called or where to get it, because the gallery shows the name beside
it. A post needs both.

## What Changes

- **A header on a picture.** A journey's picture can have lines of text in a band at the top of its canvas, in the
  dev shell's pinned monospace font (JetBrains Mono, herdr's terminal font). A GIF with a header has no captions.
- **`modules/herdr-voice/docs/social.gif`:** the gallery card's animation at 2:1, 800 px wide, under a header:
  "herdr-voice", "Security-minded local dictation for Herdr on Linux", and "herdr.dev/mods ·
  github.com/dafrick/herdr-voice". It starts at the end, with the text and the check, and loops.
- **`modules/herdr-voice/docs/social-preview.png`:** that end as a still of 1280 x 640, GitHub's social preview
  size, with everything inside its safe area.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `repo/readme-demo`: social pictures.

## Impact

`scripts/journeys/` (options, output, reporter), the preview journey, the dev shell (the font), the journeys
README. The card, `preview.png`, and the mod are unchanged, so no release.
