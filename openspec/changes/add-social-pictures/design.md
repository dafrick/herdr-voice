# Design

## 1. The header

`Picture.header` is a band of `height` canvas pixels at the top of the canvas, in its background colour; the canvas's
`centre` is centred in the rest. Each line has its text, size, colour, weight and top, and all start at the same
`x`. ImageMagick draws the band last (`-splice`, then `-annotate`), so a drawn pointer moves down with the picture.
The fonts are the dev shell's JetBrains Mono, regular and bold (`EARFUL_JOURNEY_MONO_FONT`,
`EARFUL_JOURNEY_MONO_BOLD_FONT`), pinned like the captions' font so every machine draws the same pixels.

## 2. The social pictures

Both come from the preview journey's run, with the card's crop and centre on a 1040 x 520 canvas under a 210 px
header; the GIF is scaled to 800 px, the still to 1280 px. The header's lines start where the prompt does, in herdr's
dark theme colours: the name in the foreground, bold; the subtitle in the muted colour; where to get it in the check
mark's blue. The content keeps more than 100 px from each edge of the still, so GitHub's 40 px safe margin holds.
