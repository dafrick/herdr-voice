# Spec Delta

## MODIFIED Requirements

### Requirement: Executable user journeys
The repo SHALL provide a journey runner: Playwright tests with described steps that drive the mod in a headless,
pinned herdr-app against Earful's test mode, and a reporter that writes a clickable storyboard, a GIF per path and
an index to `.dev/journeys/storyboards/`. A journey SHALL pass or fail as a test. No storyboard, GIF, screenshot or
graph SHALL be committed, except a module's README demo GIF, and `journey-check` SHALL fail on a tracked file under
a module's `docs/journeys/`.

#### Scenario: Storyboard from a journey
- **GIVEN** a journey with two tests that share their first three steps and differ at a check
- **WHEN** a contributor runs `just journey-run`
- **THEN** the storyboard in `.dev/journeys/storyboards/` shows the three steps once, then the check with both
  branches, and each path has a GIF

#### Scenario: UI no longer matches
- **GIVEN** a journey asserts the control shows "Copied to clipboard"
- **WHEN** the mod's message changes
- **THEN** the journey fails at that step

#### Scenario: Pictures are not compared with committed ones
- **GIVEN** a change that moves the mic by a few pixels and keeps every asserted text
- **WHEN** `just check` runs
- **THEN** `journey-check` passes, and the new storyboard shows the moved mic

#### Scenario: Shared steps differ between paths
- **GIVEN** two paths of a journey whose shared first step looks different
- **WHEN** the journey runs
- **THEN** it fails and names the step and both paths

#### Scenario: A committed storyboard
- **GIVEN** a file under `modules/herdr-voice/docs/journeys/` added to git
- **WHEN** `just check` runs
- **THEN** `journey-check` fails and names the file

## ADDED Requirements

### Requirement: Selective journey runs
`journey-check` SHALL select journeys from the files changed since the merge base with `origin/main`, working
tree included, renames counted on both sides. Files on an explicit list SHALL select nothing; a changed journey
file SHALL select that journey; other Earful files SHALL select the `@smoke` paths, except Earful's protocol and
test mode (any file containing `feature = "test-mode"`); every other file SHALL select every journey.

#### Scenario: A docs change
- **GIVEN** a change to `CONTRIBUTING.md` and an ADR only
- **WHEN** `just check` runs
- **THEN** `journey-check` runs no journey and says nothing was selected

#### Scenario: A journey file alone
- **GIVEN** a change to `modules/herdr-voice/tests/journeys/paste.journey.ts` only
- **THEN** only the paste journey runs

#### Scenario: A deleted journey file
- **GIVEN** a change that deletes `modules/herdr-voice/tests/journeys/limits.journey.ts` only
- **THEN** no journey runs and `journey-check` passes

#### Scenario: A mod change
- **GIVEN** a change to `modules/herdr-voice/mod/lib/rpc.js`
- **THEN** every journey runs

#### Scenario: An unknown file
- **GIVEN** a change to `scripts/lib/tools.ts`, which no list names
- **THEN** every journey runs

#### Scenario: A move
- **GIVEN** a change that moves `modules/herdr-voice/mod/lib/footer.js` to `docs/footer.js`
- **THEN** every journey runs

#### Scenario: Earful code
- **GIVEN** a change to `modules/earful/crates/earful/src/session/run.rs` only
- **THEN** the paths tagged `@smoke` run, and no other

#### Scenario: Earful's protocol or test mode
- **GIVEN** a change to `modules/earful/schema/earful.openrpc.json`, `modules/earful/crates/earful/Cargo.toml` or `modules/earful/crates/earful/src/session/testmode.rs`
- **THEN** every journey runs

#### Scenario: A file with test-mode code
- **GIVEN** a change to `modules/earful/crates/earful/src/models/download.rs`, which contains `feature = "test-mode"`
- **THEN** every journey runs

#### Scenario: The demo GIF by hand
- **GIVEN** a change to `modules/herdr-voice/docs/demo.gif` only
- **THEN** every journey runs, the demo's included

#### Scenario: Real-audio journeys are never selected
- **GIVEN** a change to `modules/herdr-voice/tests/journeys/setup.real.journey.ts` only
- **THEN** `journey-check` runs no journey

#### Scenario: Everything on request
- **WHEN** a contributor runs `just journey-check all`
- **THEN** every journey runs, whatever changed

### Requirement: Selection fails safe
When the changed files cannot be found, `journey-check` SHALL run every journey locally and SHALL fail in CI.

#### Scenario: No main branch locally
- **GIVEN** a clone without `origin/main`
- **WHEN** `just check` runs on a contributor's machine
- **THEN** every journey runs and the reason is printed

#### Scenario: Shallow clone in CI
- **GIVEN** a CI checkout without history
- **THEN** `journey-check` fails and says it cannot find the merge base

### Requirement: The smoke set covers the protocol
After every run that includes all `@smoke` paths, `journey-check` SHALL fail unless those paths together made every
protocol call the mod's code names and received every event topic it subscribes to, counting only the mod's own
connection and calls that reached a handler, and naming what is missing. It SHALL fail when no path is tagged
`@smoke`, and a changed journey file that has or had a `@smoke` tag SHALL select the smoke set.

#### Scenario: A new call
- **GIVEN** a change that makes the mod call `models.remove` from a path not tagged `@smoke`
- **WHEN** a smoke run passes its paths
- **THEN** `journey-check` fails and names `models.remove`

#### Scenario: The fixture's own calls do not count
- **GIVEN** the only `service.stop` request comes from the fixture's `earful service stop --now`
- **THEN** it does not count as covered

#### Scenario: A removed tag
- **GIVEN** a change that removes `@smoke` from "Buttons say they worked" only
- **WHEN** `just check` runs
- **THEN** the smoke set runs and `journey-check` fails, naming `config.set`, `result.copy` and `result.clear`

#### Scenario: Full coverage
- **GIVEN** the `@smoke` paths make every call the mod names
- **WHEN** a smoke run passes
- **THEN** `journey-check` passes

### Requirement: Journeys that passed are not run again locally
`journey-check` SHALL skip the paths that passed before with the same hash of every file the selection does not
ignore and of the run's environment. The hash SHALL be taken before and after the run, and no stamp written when
they differ. CI SHALL keep no stamp.

#### Scenario: A second push
- **GIVEN** `just check` passed with every journey selected
- **WHEN** only a doc changes and `just check` runs again
- **THEN** no journey runs

#### Scenario: A smoke run does not stand for a full one
- **GIVEN** `just check` passed with only the `@smoke` paths selected
- **WHEN** `just journey-check all` runs with nothing changed
- **THEN** only the paths not tagged `@smoke` run

#### Scenario: A file changed during the run
- **GIVEN** `modules/herdr-voice/mod/popup.js` is edited while `journey-check` runs
- **WHEN** the run passes
- **THEN** no stamp is written, and the next `just check` runs the journeys again

### Requirement: Pull request storyboards
A CI run of a pull request that ran journeys SHALL keep their storyboards and failure screenshots as a workflow
artifact, and its job summary SHALL list the journeys, their results, why each ran, and link the artifact. No job
that runs a pull request's code SHALL hold a token that can write to the repo.

#### Scenario: A pull request with UI changes
- **GIVEN** a pull request that changes `modules/herdr-voice/mod/popup.js`
- **WHEN** CI completes
- **THEN** the check job's summary links a `storyboards` artifact with every journey's storyboard

#### Scenario: A failing journey
- **GIVEN** a pull request whose `dictate` journey fails
- **THEN** the artifact holds the failure screenshots, and the job summary names the failing path and links them

#### Scenario: A pull request without UI changes
- **GIVEN** a pull request that changes only docs
- **THEN** no journey runs and no artifact is kept

### Requirement: Main's storyboard reference
CI SHALL run every journey on main every night that main has moved since the last full run whose journeys passed,
and on request, and SHALL publish the storyboards on the repo's GitHub Pages site. Only a run on main
SHALL deploy. A failing full run SHALL keep the last good reference and open or update one issue.

#### Scenario: Main moved
- **GIVEN** a merge to main since the last full run
- **WHEN** the nightly run starts
- **THEN** every journey runs and the Pages site shows each journey's storyboard, naming the commit

#### Scenario: Main did not move
- **GIVEN** no commit on main since the last successful full run
- **THEN** the nightly run stops without running journeys

#### Scenario: Started from another branch
- **GIVEN** a maintainer starts the workflow by hand on a branch
- **THEN** the journeys run and nothing is deployed

#### Scenario: A journey fails on main
- **GIVEN** a journey that fails in main's full run
- **THEN** the Pages site keeps the last good reference, and an issue labelled `journeys` is opened or commented on

### Requirement: Releases need a full journey run
Each release workflow SHALL run every journey at the tagged commit for a pushed tag, and SHALL NOT publish unless
they pass.

#### Scenario: A journey fails at the tag
- **GIVEN** a pushed tag whose commit breaks a journey outside the smoke set
- **WHEN** the release workflow runs
- **THEN** its journeys job fails and nothing is published

#### Scenario: A dry run
- **GIVEN** a pull request that changes the release workflow
- **THEN** the dry run does not run the journeys job
