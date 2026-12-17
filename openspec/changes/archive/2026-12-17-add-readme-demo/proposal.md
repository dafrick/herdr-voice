# Proposal

## Why

The root README tells what herdr-voice does but does not show it. A short animation, at the top, shows the value
at a glance: press a key, speak, and the words land in the agent's prompt, unsent. A hand-made recording would
drift from the product as it changes; ADR 0018 says what people see of a journey is generated from a test.

## What Changes

- **A demo journey.** `modules/herdr-voice/tests/journeys/demo.journey.ts`, one path of about 12 s: an agent waits
  for a prompt, the person presses Ctrl+Space, the mic shows Starting, then records with its level meter; they say
  "Add a test for the login flow", the mic shows Transcribing, the text lands in the prompt unsent, they add a few
  words and press Enter themselves. Earful's gates hold every state for its screenshot.
- **A demo GIF from it.** The runner writes the demo journey's path to the module's `docs/demo.gif` as well as its
  storyboard: extra frames taken inside a step (`journey.frame()`), a time per frame, short captions without step
  numbers, cropped to the terminal. `journey-check` fails when the GIF is out of date, missing or left over.
- **A neutral agent look.** The journeys' stand-in agent gets a look for the demo: a short earlier exchange and an
  input line between two rules, plain, like no real product.
- **README.** The root README and the mod's README show the GIF.

## Capabilities

### New Capabilities

- `repo/readme-demo`: a module's README demo, generated from a journey and checked like its storyboards.

### Modified Capabilities

None.

## Impact

- Runner (`scripts/journeys/`): `journey.frame()`, the step option `hold`, the journey option `demo`, the demo GIF in
  the reporter and in `journey-check`. Other journeys and their GIFs do not change.
- herdr-voice: a new journey, `docs/demo.gif` (under 2 MB) and its frames under `docs/journeys/demo/`.
- Depends on `add-repo-foundation` (the runner) and `add-voice-dictation` (the mic, Earful's gates).
