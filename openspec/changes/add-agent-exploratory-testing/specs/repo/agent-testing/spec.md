# Spec Delta

## Purpose

How agents test the modules as a person would: real audio, real Earful, real models, the real mod in a clean
herdr-app, with written plans and charters and a report for every release candidate.

## ADDED Requirements

### Requirement: Virtual microphone
The repo SHALL provide a virtual microphone that runs without root on Linux: a private sound server per sandbox
whose default source plays what it is given, reachable only through a Unix socket in a private folder, with ALSA
routed to it whatever the program's HOME. It SHALL play a clip on cue and return when the clip has played, speak
given text, and never use the user's own sound server.

#### Scenario: A clip is transcribed
- **GIVEN** a started virtual mic and Earful running in its environment
- **WHEN** an agent starts a dictation, plays `en-raven.wav` into the mic and finishes
- **THEN** the transcript contains the clip's key words

#### Scenario: Two at once
- **GIVEN** two sandboxes, each with its own virtual mic
- **WHEN** a clip plays into the first
- **THEN** a dictation in the second records silence

### Requirement: Virtual microphone cleanup
Every process the virtual microphone starts SHALL be stopped when it is stopped, by the next start after a crash, or
by `just dev-clean`, and its folders SHALL be removed.

#### Scenario: Killed sandbox
- **GIVEN** a sandbox whose test was killed with its virtual mic running
- **WHEN** a contributor runs `just dev-clean`
- **THEN** no sound server, player or Earful of that sandbox is running and its folders are gone

### Requirement: Explore sandbox
`just explore-run start` SHALL start a clean, isolated sandbox with a headless herdr-app, the mod, real Earful and a
virtual mic, from the working tree or, with `--release <tag>`, from that release installed as a fresh user would.
It SHALL print how to drive the window, take a screenshot, record a GIF and speak into the mic. `just explore-clean`
SHALL leave nothing of it behind. Sandboxes SHALL run beside the journeys and beside one another without either
noticing.

#### Scenario: Driving through just
- **GIVEN** a running explore sandbox
- **WHEN** an agent runs `just explore-run --help`
- **THEN** it lists every command for driving the sandbox, and each runs as `just explore-run <name> <command>`

#### Scenario: From a release
- **GIVEN** a published release candidate
- **WHEN** an agent runs `just explore-run start --release herdr-voice-v0.1.0-rc.1`
- **THEN** the sandbox's mod is the one from that release zip, and the mod's setup installs Earful from that
  release's lock file

#### Scenario: Beside the journeys
- **GIVEN** two explore sandboxes are running
- **WHEN** `just journey-check` runs
- **THEN** it passes, and both sandboxes are still running and unchanged

#### Scenario: Clean up
- **GIVEN** a running explore sandbox
- **WHEN** the agent runs `just explore-clean`
- **THEN** no herdr-app, Earful, sound server or player of it is running and its folders are gone

### Requirement: Real-audio journeys
The journey runner SHALL offer journeys, in `*.real.journey.ts` files, that use real Earful, real models and the
virtual mic. `just audio-journey-run` SHALL run them and only them; the regular journey commands and `just check`
SHALL never run them. They SHALL assert what the person sees, assert transcripts by their words, and check in no
output.

#### Scenario: Kept apart from the regular journeys
- **GIVEN** a `*.real.journey.ts` file in a module's journeys
- **WHEN** `just journey-run` or `just journey-check` runs
- **THEN** that file is not run, and no storyboard is written or compared for it

### Requirement: Real-audio models
Real-audio journeys SHALL take models from the shared model cache, which `just dev-clean` keeps. With `--download`
the setup path SHALL instead download the model from Earful's catalogue.

#### Scenario: First dictation for real
- **GIVEN** a fresh sandbox with no Earful and no model
- **WHEN** `just audio-journey-run --download` runs the setup journey
- **THEN** it installs Earful through the mod, downloads a model, dictates a clip through "Try it", and sees the
  clip's words in a terminal pane, unsent

#### Scenario: Cached model
- **GIVEN** the model is in the cache
- **WHEN** `just audio-journey-run` runs the setup journey
- **THEN** no model is downloaded, and setup shows the model as installed

### Requirement: Real-audio runs for release candidates
CI SHALL run the real-audio journeys with `--download` on each herdr-voice release candidate, against its published
release assets, after the release workflow has published them.

#### Scenario: Release candidate
- **GIVEN** the tag `herdr-voice-v0.1.0-rc.2` is pushed
- **WHEN** the herdr-voice release workflow has published it
- **THEN** the real-audio journeys run against that release's assets, with the model download

### Requirement: Manual test plans
A module MAY keep manual test plans in Markdown in its `tests/plans/`. A plan's title SHALL name its case-id prefix,
unique in the module, and each case SHALL have an id of that prefix and a number, never reused, and either steps and
expected results or only a link to the journey test that automates it. herdr-voice SHALL have a release-candidate
plan that starts from a fresh user installing the real release zip.

#### Scenario: Release-candidate plan
- **GIVEN** `modules/herdr-voice/tests/plans/release-candidate.md`
- **WHEN** an agent follows it
- **THEN** its first case installs the mod from the release zip into a clean sandbox

### Requirement: Plans check
`plans-check` SHALL be part of `just check` and report each broken plan rule, missing charter section or missing
journey as `file:line: rule: message`.

#### Scenario: Broken journey link
- **GIVEN** a case links `setup.real.journey.ts › downloads a model` and that test is renamed
- **WHEN** `just check` runs
- **THEN** `plans-check` fails, naming the plan file, the line and the case id

#### Scenario: Automated case keeps its steps
- **GIVEN** a case with a journey link that still lists steps
- **WHEN** `just check` runs
- **THEN** `plans-check` fails and says the steps should be removed

### Requirement: Exploratory charters
A charter SHALL be a `*.charter.md` file in a module's `tests/plans/` with a mission, a timebox and what to report,
and `plans-check` SHALL check those sections.

#### Scenario: Charter without a timebox
- **GIVEN** `ux.charter.md` has no Timebox section
- **WHEN** `just check` runs
- **THEN** `plans-check` fails and names the missing section

### Requirement: Run reports
`just plan-report <plan>` SHALL print a report skeleton naming the versions under test and each manual case, and
with `--release <tag>` SHALL find or open that tag's release-candidate issue. Reports SHALL go in that issue, never
in the repo; each finding SHALL be its own issue or a pull request comment, citing the case id when there is one.

#### Scenario: Report skeleton
- **GIVEN** the release-candidate plan with five manual cases
- **WHEN** an agent runs `just plan-report release-candidate --release herdr-voice-v0.1.0-rc.2`
- **THEN** it prints a skeleton with the tag, the Earful and herdr-app versions and one line per case, and the
  command that posts it to that tag's issue

### Requirement: Release candidates are tested by agents
Before the release it leads to, every release candidate SHALL have a green real-audio CI run, and an agent's report
of the release-candidate plan and the UX charter posted in its issue. Review SHALL enforce this; no check blocks a
release.

#### Scenario: Release without a report
- **GIVEN** `herdr-voice-v0.1.0-rc.2` has a green real-audio run but no report in its issue
- **WHEN** the owner reviews the pull request that sets version `0.1.0`
- **THEN** the review asks for the report first, and no check fails
