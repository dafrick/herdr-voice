# Proposal

## Why

herdr-voice goes on the herdr.dev/mods gallery. A gallery card shows the mod's `preview.png`, cropped to 16:10 from
the top left; ours is a still of the whole window, where the mic is a few pixels. The owner wants the card to show
the mic itself taking a prompt, from the mod's own drawing, and the README to show where the mic sits, setup and
the settings popup. The demo GIF shows the whole window, so the mic is a small part of it.

## What Changes

- **Pictures from journeys.** A journey lists the pictures it writes: a GIF, an animated PNG (APNG) or a still,
  each with a crop, a width, a canvas to centre it on, a hand-drawn ring and a drawn pointer. They replace the
  demo option; `journey-check` checks every one as it checks the demo GIF now.
- **`modules/herdr-voice/preview.png`:** a still, 960 x 600, of the mic under an agent's prompt line, drawn three
  times as large, on the left of the terminal area, with the text the mod inserted and the check mark. The gallery
  shows only a static PNG (design 5).
- **`docs/card-animation.png`:** an APNG of the same journey, growing right: idle, a click, recording while someone
  speaks (the prompt's cursor blinking), a click on ■, Transcribing, then the inserted text, held longest. Its first
  frame is that end.
- **`docs/layout.png`:** the demo window while you speak, with a red ring around the mic.
- **`docs/setup.png` and `docs/settings.png`:** setup's first screen and the settings popup.
- **`docs/demo.gif`:** cropped to the terminal pane, with herdr zoomed to 1.3.
- **Earful's test script** can hold the audio at chosen points until a gate opens (`holds`), so a journey takes a
  screenshot of the meter at each point while someone speaks.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `repo/readme-demo`: a module's pictures, beyond the demo GIF.

## Impact

`scripts/journeys/` (options, output, reporter, run), the herdr-voice demo, preview, setup and settings journeys,
Earful's test mode (`audio/test_source.rs`, `transcribe/script.rs`), the journey READMEs and the mod's
CONTRIBUTING. No user-facing behaviour changes: the in-app mic stays bottom right and grows left.
