# Design

## 1. The board

`Picture.kind` gains `board`, a still made of several screenshots. `Picture.board` holds its canvas size, in its
own pixels, its panels and its arrows:

- a panel is a step's screenshot cropped to a box (screenshot pixels), its top left placed at a point of the board;
- an arrow runs from one point to another, bowed up a little and wobbling as a pen does, with an open head of two
  strokes, in the ring's red (`#e0312b`); its label is centred above its middle, in the same red, tilted a little.

The board's background is the colour of the first panel's top left pixel, as a canvas's is. A `header` is drawn on
the board where its lines say, without a band, since the panels are placed where they go. ImageMagick draws it all
in one call (`xc:` canvas, `-composite` per panel, `-draw` polylines, `-annotate`), then scales it to `width`; the
PNG has no dates, so reruns give the same bytes, and it is compared like a still. Each arrow's points are fixed
numbers from its ends, so every run draws the same pixels. A board takes no frames, holds or pointers, like a still.

The label font is Excalifont, Excalidraw's handwriting font (OFL-1.1, in nixpkgs): it matches the hand-drawn ring
and arrows. The dev shell pins its Latin file as `EARFUL_JOURNEY_HAND_FONT`. The other free handwriting font in
nixpkgs, xkcd-font, is CC BY-NC and not redistributable.

## 2. The card

The board is 1200 x 750 (16:10), scaled to 960 x 600. Everything sits on one grid, 64 px from the left and right
edges: the header's lines start at the left edge, the idle mic's left edge is there, and the done check's right edge
is at the right edge. The header is the social pictures' name and tagline, larger; the card has no line of where to
get it, since the gallery links the mod. The three states are the preview journey's own screenshots, idle
(`preview-idle`), recording with the meter held on speech (`preview-point-stop`, whose drawn pointer is only in the
animation) and done (`preview-done`), each cropped to the control alone and centred on one row. The arrows fill the
gaps between them, their labels above them. The dictated text is the prompt line of `preview-done`, under the row,
ending at the right edge with the done state above its end.

At card size (300 to 400 px wide), the labels, the name and the tagline stay legible: each is checked in a 360 px
wide render before it is committed.

## 3. The tagline

"Security-minded local dictation for Herdr on Linux": sentence case where it starts a line (the card, the social
pictures), lower case after the name in the gallery title (`RECIPE.md`'s heading,
"herdr-voice: security-minded local dictation for Herdr on Linux"). A unit test pins the title, and that it never
says "secure" alone; the pictures pin themselves through `journey-check`. `gallery/herdr-voice/` takes the new
title and card from the next release (`just gallery-gen`); this change does not edit it.
