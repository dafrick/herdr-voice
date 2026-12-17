# Spec Delta

## Purpose

How agents test the modules as a person would: real audio, real Earful, real models, the real mod in a clean
herdr-app, with written plans and charters and a report for every release candidate.

## ADDED Requirements

### Requirement: Virtual microphone
The repo SHALL provide a virtual microphone that runs without root: a private sound server per sandbox whose
default source plays what it is given, with ALSA routed to it. It SHALL start and stop on request, play a clip on
cue and return when the clip has played, and SHALL never use the user's own sound server.

#### Scenario: A clip is transcribed
- **GIVEN** a started virtual mic and Earful running in its environment
- **WHEN** an agent starts a dictation, plays `en-raven.wav` into the mic and finishes
- **THEN** the transcript contains the clip's key words

#### Scenario: Two at once
- **GIVEN** two sandboxes, each with its own virtual mic
- **WHEN** a clip plays into the first
- **THEN** a dictation in the second records silence

### Requirement: Explore sandbox
`just explore` SHALL start a clean, isolated sandbox with a headless herdr-app, the mod, real Earful and a virtual
mic, from the working tree or, with `--release <tag>`, from that release installed as a fresh user would. It SHALL
print how to drive the window, take a screenshot, record a GIF and speak into the mic, and SHALL leave nothing
behind once stopped. It SHALL run beside the journeys and other sandboxes without either noticing.

#### Scenario: From a release
- **GIVEN** a published release candidate
- **WHEN** an agent runs `just explore --release herdr-voice-v0.1.0-rc.1`
- **THEN** the sandbox's mod is the one from that release zip, and the mod's setup installs Earful from that
  release's lock file

#### Scenario: Beside the journeys
- **GIVEN** an explore sandbox is running
- **WHEN** `just journey-check` runs
- **THEN** it passes, and the sandbox is still running and unchanged

#### Scenario: Clean up
- **GIVEN** a running explore sandbox
- **WHEN** the agent stops it
- **THEN** its herdr-app, Earful and sound server have exited and its folder under `.dev/` is gone

### Requirement: Real-audio journeys
The journey runner SHALL offer journeys that use real Earful, real models and the virtual mic, run by
`just journey-real` and not by `just check`. They SHALL assert what the person sees, assert transcripts by their
words, and check in no output. They SHALL take models from a cache, except in `just journey-real --download`,
which downloads them from Earful's catalogue and runs once per release candidate. CI SHALL run them for every release-candidate tag.

#### Scenario: First dictation for real
- **GIVEN** a fresh sandbox with no Earful and no model
- **WHEN** `just journey-real --download` runs the setup journey
- **THEN** it installs Earful through the mod, downloads a model, dictates a clip through "Try it", and sees the
  clip's words in a terminal pane, unsent

#### Scenario: Cached model
- **GIVEN** a cached model
- **WHEN** `just journey-real` runs the setup journey
- **THEN** no model is downloaded, and setup shows the model as installed

#### Scenario: Not in the check
- **GIVEN** a pull request that changes only the mod
- **WHEN** `just check` runs
- **THEN** no real-audio journey runs

### Requirement: Manual test plans
A module MAY keep manual test plans in Markdown in its `tests/plans/`. Each case SHALL have an id unique in the
module and either steps and expected results or a link to the journey that automates it, never both. `plans-check`
SHALL be part of `just check` and fail on a case that breaks these rules or links a journey that does not exist.
herdr-voice SHALL have a release-candidate plan that starts from a fresh user installing the real release zip.

#### Scenario: Broken journey link
- **GIVEN** a case links `setup.real.journey.ts › downloads a model` and that test is renamed
- **WHEN** `just check` runs
- **THEN** `plans-check` fails, naming the plan file, the line and the case id

#### Scenario: Automated case keeps its steps
- **GIVEN** a case with a journey link that still lists steps
- **WHEN** `just check` runs
- **THEN** `plans-check` fails and says the steps should be removed

### Requirement: Exploratory charters and reports
A charter SHALL state a mission, a timebox and what to report. `just plan-run <plan|charter>` SHALL print a report
skeleton naming the versions under test and each manual case, and with `--release <tag>` SHALL find or open that
tag's release-candidate issue. Reports SHALL go in that issue, never in the repo; each finding SHALL be its own
issue or a pull request comment, citing the case id when there is one.

#### Scenario: Report skeleton
- **GIVEN** the release-candidate plan with five manual cases
- **WHEN** an agent runs `just plan-run release-candidate --release herdr-voice-v0.1.0-rc.2`
- **THEN** it prints a skeleton with the tag, the Earful and herdr-app versions and one line per case, and the
  command that posts it to that tag's issue

### Requirement: Release candidates are tested by agents
Every release candidate SHALL get a passing `just journey-real` run, an agent run of the release-candidate plan and
an agent run of the UX charter, reported in its issue, before the release it leads to.

#### Scenario: Release without a report
- **GIVEN** `herdr-voice-v0.1.0-rc.2` has no report in its issue
- **WHEN** the owner reviews the pull request that sets version `0.1.0`
- **THEN** the review asks for the report first, and no check blocks the release
