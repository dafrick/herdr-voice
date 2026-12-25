# herdr-voice's user journeys

Each `*.journey.ts` here is one user journey (ADR 0021), and each test in it one path. `helpers.ts` holds the shared
setup; `fake-agent.mjs` is a stand-in agent with an input line. `demo.journey.ts` makes the README demo,
`../../docs/demo.gif`, with the stand-in agent's `--demo` look, and `docs/layout.png`; `preview.journey.ts` makes
the gallery card, `../../preview.png` (a board of three states: the gallery shows no animated PNG),
`docs/card-animation.png`, and the social pictures, `docs/social.gif` and `docs/social-preview.png`. Setup and the
settings journey make `docs/setup.png` and `docs/settings.png`.

## Run

From the repo root, in the dev shell, on Linux (or in the dev container):

- `just journey-run` runs the journeys your changes select, or those you name (`just journey-run dictate`, `smoke`,
  `all`), and writes their storyboards to `.dev/journeys/storyboards/`; open its `index.html`. Main's are on the
  repository's GitHub Pages site.
- `just journey-check` (part of `just check`) fails when a selected journey fails or one of its pictures is stale.
- `just journey-stress-run`: reproduces #47 under stress-ng (`tests/stress/`); not in `just check`.

How to write one, and the runner's traps: [`scripts/journeys/README.md`](../../../../scripts/journeys/README.md).

## Traps specific to the mod

- The journeys float the mic over herdr's tab node with `props.journey`, and run Earful's test-mode build with a
  test script per path ([Earful's test scripts](../../../earful/CONTRIBUTING.md#test-scripts)).
- In a journey the mic records what it shows in shared `journey.shown.herdr-voice`, and the popup in
  `journey.shown.herdr-voice/popup`. The pulsing "Starting" mic and the "Transcribing" spinner hold still, because
  a screenshot waits for a still window.
- A script's `open_delay_ms` keeps a dictation starting; `devices` gives named microphones at steady levels for the
  device test.
- The demo's level meter is even and steady, because it follows Earful's steady test tone.
- Outside a journey (no `props.journey`, or a copy of the mod without the journeys' overlay, `overlay/`, as every
  release is) none of this happens, and `journey-release` is ignored.
