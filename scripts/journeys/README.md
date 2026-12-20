# The journey runner

Runs the user journeys (ADR 0021): Playwright Test files at `modules/<module>/tests/journeys/<journey>.journey.ts`,
one test per path, each in a fresh headless herdr-app with the module's `mod/` installed. A journey is a test that
passes or fails; its storyboard is built from the run into `.dev/journeys/storyboards/` (a folder per module and a
top `index.html`), never committed.

## Run

- `just journey-check` (part of `just check`) runs only the journeys your changes since `origin/main` can affect
  (`select.ts`; `just journey-check all` runs every one, and needs no git history) and fails, naming the path, when
  one fails. `node scripts/journeys/run.ts plan` prints the selection and why. Locally it skips the paths that
  passed with the same files and environment (`stamp.ts`, `.dev/journeys/passed.json`); CI never does.
- `just journey-run` runs the same selection, or the journeys you name, `smoke` or `all`, and always runs them.
- Screenshots that explain a failure go to `.dev/journeys/failures/`; the log names each.
- A path tagged `@smoke` (`{ tag: "@smoke" }`) is in the smoke set, which a change to Earful that is neither its
  protocol nor its test mode runs. Together the smoke paths must use every protocol method and event the mod's code
  names (`journey.smoke-coverage`, `lib/coverage.ts`); a method name built at runtime fails that check, so name
  methods as literals. A callback that takes the client's `call` must keep the parameter name `call`, or the calls
  made through it go unchecked and the check fails.
- A journey of one path marked `demo` in its options is also written to the module's `docs/demo.gif` (the README
  demo), the one committed file. `journey-run` rewrites it when a run of every path of its journey makes a GIF that
  differs; `journey-check` fails while it is stale.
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
- A screenshot after nothing was sent to the window (no input, no `do`, no `hc` but `hc read`) is one capture when
  it equals the last settled frame byte for byte; any difference settles in full (`lib/herdr.ts` `settle`,
  `FrameMemory`). So a step that waits for a change the app makes on its own must assert it in its body, as
  `sample/tests/journeys/settle.journey.ts` does: the screenshot then sees the change and waits for it to end.
- Never install Playwright's browsers; only its test runner is used, from the pnpm lock file.
- The sandbox script is vendored from the pinned herdr-app release with small fixes (`sandbox/UPSTREAM.md`).
  Each sandbox has its own name and herdr-core session, so a herdr you run yourself is never touched.
