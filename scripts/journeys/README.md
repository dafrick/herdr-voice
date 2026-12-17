# The journey runner

Runs the user journeys (ADR 0018): Playwright Test files at `modules/<module>/tests/journeys/<journey>.journey.ts`,
one test per path, each in a fresh headless herdr-app with the module's `mod/` installed. It writes each module's
storyboards to `modules/<module>/docs/journeys/`.

## Run and update

- `just journey-run` runs every journey and rewrites the storyboards, GIFs and screenshots. Commit them with the
  change.
- `just journey-check` (part of `just check`) runs them into a copy and fails, naming the journey, when one fails
  or a file differs. Screenshots may differ by a small per-pixel tolerance (`lib/output.ts`), and `journey-run` keeps
  a screenshot that is within it, so reruns change nothing. A screenshot beyond it is kept, with the new one, in
  `.dev/journeys/failures/` for a look.
- A journey of one path marked `demo` in its options is also written to the module's `docs/demo.gif` (the README
  demo), which `journey-check` compares too.
- Journeys run on Linux only, in the dev shell; on macOS and Windows, use the dev container. `just dev-clean`
  stops sandboxes left behind.

## Write one

Import `test` and `expect` from `journey.ts`; its header comment has an example, and its types list the steps
(`journey.you`, `service`, `check`, `outcome`, `note`), the options (`test.use({ journeyOptions })`) and the
`expect(herdr)` matchers. `lib/herdr.ts` drives the app and `lib/earful.ts` scripts Earful. The smallest complete
example, a mod with one label and a journey with two paths, is in `sample/`.

## Traps

- Steps with the same id in different tests are one step: give them the same title, and make them look the same on
  every path (the reporter compares their screenshots).
- A `check` or `outcome` step must assert what the person sees, through `expect(herdr)`.
- Assert every notification a path posts. herdr closes one after 5 s, but in a journey it stays open until the step
  that asserts it with `toShowNote` ends, so screenshots do not depend on timing.
- Before the first step the fixture sends `<mod>.journey-ready` until each docked or floated mod accepts it, so a
  mod's command loop must ignore commands it does not know.
- A mod reports what it shows for `toShowInMod` only in a journey: its layout props say so and the window has
  `HERDR_JOURNEY_SANDBOX=1`, which only the fixture sets. It then holds its timed forms (a check mark, a note) until
  it gets `<mod>.journey-release`, which the asserting step sends after its screenshot.
- Never install Playwright's browsers; only its test runner is used, from the pnpm lock file.
- The sandbox script is vendored from the pinned herdr-app release with small fixes (`sandbox/UPSTREAM.md`).
  Each sandbox has its own name and herdr-core session, so a herdr you run yourself is never touched.
