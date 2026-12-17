# Proposal

## Why

The journeys (ADR 0018) prove the mod against a scripted Earful: no microphone, no model, no download. The owner's
hand test of rc.1 found thirteen problems the journeys could not see, from "Try it" not using the mic to settings
lost without saving. Agents do most of the work here, so agents should also test the product as a person uses it:
real audio, real Earful, real models, the real mod in a clean herdr-app. On agentbox a virtual microphone works
without root, and Earful rc.1 transcribed a clip played into it. What is missing is the tooling around that, and a
routine for using it.

## What Changes

- **A virtual microphone** (`just vmic …`): start and stop a private PulseAudio with a null sink and a virtual
  source as the default, ALSA routed to it; play a clip into it on cue; optionally speak any text through a local
  text-to-speech engine.
- **`just explore`**: a clean, isolated sandbox for an exploring agent, from a release (`--release <tag>`) or the
  working tree, with real Earful, the virtual mic and a headless herdr-app. It prints how to drive it, take
  screenshots, record a GIF and speak into the mic. It runs beside the journeys and cleans up after itself.
- **Real-audio journeys**: a journey option for real Earful and the virtual mic, and a first journey: setup, model
  download, "Try it" with the mic, real transcription, text in a pane. `just journey-real` runs them, outside
  `just check`, with models cached; every release candidate runs them.
- **Manual test plans that agents run**: Markdown next to the code they test, changed in the same pull request as
  the behaviour. Each case has an id, steps and expected results, or a link to the journey that automates it, so the
  plans shrink as journeys grow. `plans-check` (in `just check`) checks the format and the links. One plan is the
  release-candidate plan: a fresh user installs the real release zip.
- **Exploratory sessions**: a short charter format (mission, timebox, what to report). Findings become issues or
  pull request comments; run reports go in one issue per release candidate, never in the repo. `just plan-run`
  writes the report skeleton for a plan or a charter.
- **A UX trial run**: an agent runs a UX charter on rc.1 with the new tooling and its own taste (no checklist), and
  the result is compared with the owner's thirteen findings; then it runs on rc.2.
- **CONTRIBUTING**: a short "Testing" section with the test layers and pointers, and a line in "Releases".

## Capabilities

### New Capabilities

- `repo/agent-testing`: the virtual mic, the explore sandbox, real-audio journeys, manual test plans and their
  check, exploratory charters and release-candidate reports.

### Modified Capabilities

None. ("Executable user journeys" in `add-repo-foundation` stays as it is: real-audio journeys are a separate,
unchecked-in kind; see design 3.)

## Impact

- New: `scripts/vmic/`, `scripts/explore/`, `scripts/plans/` (with `plans-check`), a journey option in
  `scripts/journeys/`, `modules/herdr-voice/tests/plans/`, a real-audio journey in
  `modules/herdr-voice/tests/journeys/`, recipes `vmic`, `explore`, `journey-real`, `plan-run`, `plans-check`.
- Dev shell: PulseAudio tools, ALSA's PulseAudio plugin, and (task 1.3) a text-to-speech engine, which needs the
  dependency assessment of ADR 0020 (Proposed in #31) first.
- CI: `journey-real` on release-candidate tags and by hand. `just check` gains only `plans-check`.
- Depends on `add-repo-foundation` (runner, dev shell) and `add-voice-dictation` (the mod, Earful's release builds).
