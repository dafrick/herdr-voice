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
- CI runs `journey-check` in six shards at once (`--shard=<i>/<n>`, or `JOURNEY_SHARD` and `JOURNEY_SHARDS`: paths,
  balanced by their times in `timings.json`, which `just journey-timings-gen` rewrites from main's CI), each writing a
  blob report, and merges them (`--merge`, `just journey-shards-report`): the reporter runs there, over every path.
- `just journey-run` runs the same selection, or the journeys you name, `smoke` or `all`, and always runs them.
- Screenshots that explain a failure go to `.dev/journeys/failures/`; the log names each.
- A path tagged `@smoke` (`{ tag: "@smoke" }`) is in the smoke set, which a change to Earful that is neither its
  protocol nor its test mode runs. Together the smoke paths must use every protocol method and event the mod's code
  names (`journey.smoke-coverage`, `lib/coverage.ts`); a method name built at runtime fails that check, so name
  methods as literals. A callback that takes the client's `call` must keep the parameter name `call`, or the calls
  made through it go unchecked and the check fails.
- A journey's `pictures` option lists the pictures it writes to its module folder, the only committed output: a GIF or
  animated PNG of a path, a still of one step, or a board of several steps' parts joined by hand-drawn arrows, with a
  crop, a canvas to centre it on, a red ring around a box and a drawn pointer (`journey.ts`). `journey-run` rewrites a
  picture when a run of its path makes one that differs; `journey-check` fails while one is stale or missing, or,
  after a run of every path, when a file in a module's `docs/` is no journey's picture. `zoom` and `scale` draw herdr
  larger for them.
- `JOURNEY_STEP_TIMING=<file>` (off by default) appends one JSON line per step to `<file>`: how long its body, its
  screenshot (the captures and pauses of `settle`) and the release of held notes took. It is for speeding the
  journeys up; nothing asserts on it. A step that fails writes no line.
- Journeys run on Linux only, in the dev shell; on macOS and Windows, use the dev container. Each sandbox has a
  watchdog that stops it when its worker dies; a run that still leaves a sandbox process fails (`teardown.ts`).
  `just dev-clean` stops sandboxes left behind.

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
- A mod reports what it shows for `toShowInMod` only in a journey: its layout props say so and its copy in the
  sandbox has the module's journey overlay (`tests/journeys/overlay/`, laid over the mod), which a release never
  ships. It then holds its timed forms (a check mark, a note) until
  it gets `<mod>.journey-release`, which the asserting step sends after its screenshot.
- Never install Playwright's browsers; only its test runner is used, from the pnpm lock file.
- The sandbox script is vendored from the pinned herdr-app release with small fixes (`sandbox/UPSTREAM.md`).
  Each sandbox has its own name and herdr-core session, so a herdr you run yourself is never touched.
