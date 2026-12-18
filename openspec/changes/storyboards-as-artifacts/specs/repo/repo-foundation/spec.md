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

### Requirement: Journeys declare their areas
Each journey SHALL declare the UI areas it goes through as tags, and each area SHALL be a folder of the module's
`mod/`. A file in one area SHALL import only from its own area and the shared `lib/`, except a declared host.
`journey-check` SHALL validate this map on every run, whatever changed.

#### Scenario: A journey without areas
- **GIVEN** a journey file whose top `describe` has no area tag, or a tag that names no folder of `mod/`
- **WHEN** `just check` runs, whatever changed
- **THEN** `journey-check` fails and names the file

#### Scenario: An area imports another
- **GIVEN** a file in `mod/control/` that imports from `mod/popup/`
- **THEN** `journey-check` fails and names the import

### Requirement: Selective journey runs
`journey-check` SHALL run only the journeys that the files changed since the merge base with `origin/main`,
working tree included, select: an area's file its tagged journeys, a journey file itself, other mod or journey
files all the module's journeys. The runner, the environment and Earful SHALL select every journey, as SHALL
changed files that cannot be found; other files SHALL select none.

#### Scenario: A docs change
- **GIVEN** a change to `CONTRIBUTING.md` and an ADR only
- **WHEN** `just check` runs
- **THEN** `journey-check` runs no journey and says nothing was selected

#### Scenario: A change in one area
- **GIVEN** a change to `modules/herdr-voice/mod/setup/install.js`
- **WHEN** `just check` runs
- **THEN** `journey-check` runs the journeys tagged `@setup` and no other, naming the file that selected them

#### Scenario: Shared code
- **GIVEN** a change to `modules/herdr-voice/mod/lib/rpc.js`
- **THEN** every herdr-voice journey runs

#### Scenario: Earful changes
- **GIVEN** a change to `modules/earful/crates/earful/src/session/run.rs` or to Earful's protocol schema
- **THEN** every journey runs

#### Scenario: Real-audio journeys are never selected
- **GIVEN** a change to `modules/herdr-voice/tests/journeys/setup.real.journey.ts` only
- **THEN** `journey-check` runs no journey

#### Scenario: Everything on request
- **WHEN** a contributor runs `just journey-check all`
- **THEN** every journey runs, whatever changed

### Requirement: Journeys that passed are not run again
`journey-check` SHALL skip the journeys that passed before with the same content of every file the selection
reads, locally and within one pull request in CI.

#### Scenario: A second push
- **GIVEN** `just check` passed with the setup journeys selected
- **WHEN** only a doc changes and `just check` runs again
- **THEN** no journey runs

### Requirement: Pull request storyboards
CI SHALL keep the storyboards of every pull request run that ran journeys as a workflow artifact, and SHALL keep
one comment on the pull request that links them, names the journeys that ran and their result, links main's
reference for the others, and lists the steps that look different from main's. No job that runs a pull request's
code SHALL hold a token that can write to the repo.

#### Scenario: A pull request with UI changes
- **GIVEN** a pull request that changes `modules/herdr-voice/mod/popup/settings.js`
- **WHEN** CI completes
- **THEN** the pull request has one comment linking its storyboards artifact, with the journeys tagged `@popup` and
  their results

#### Scenario: A pull request without UI changes
- **GIVEN** a pull request that changes only docs
- **THEN** no journey runs, no artifact is kept and no comment is posted

#### Scenario: Comment updated, not repeated
- **GIVEN** a pull request with a storyboards comment
- **WHEN** a new push runs journeys again
- **THEN** the same comment is updated

### Requirement: Main's storyboard reference
After a UI-relevant change lands on main, CI SHALL run every journey and publish the storyboards on the repo's
GitHub Pages site. Storyboards made by a pull request SHALL NOT be published there.

#### Scenario: Main's reference
- **GIVEN** a merge to main that changes the mod
- **THEN** every journey runs and the Pages site shows each journey's storyboard, naming the commit

#### Scenario: A journey fails on main
- **GIVEN** a journey that fails in main's full run
- **THEN** the Pages site keeps the last good reference, and an issue labelled `journeys` is opened or commented on
