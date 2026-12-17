# Proposal

## Why

The journeys (ADR 0018) prove the mod against a scripted Earful: no microphone, no model, no download. The owner's
hand test of rc.1 found problems the journeys could not see, from "Try it" not using the mic to settings lost
without saving. Agents do most of the work here, so agents should also test the product as a person uses it: real
audio, real Earful, real models, the real mod in a clean herdr-app. On agentbox a virtual microphone works without
root, and Earful rc.1 transcribed a clip played into it. What is missing is the tooling around that, and a routine
for using it.

## What Changes

- **A virtual microphone**: a private sound server per sandbox whose default source plays what it is given, with
  ALSA routed to it. It plays clips on cue and speaks any text through espeak-ng.
- **An explore sandbox** (`just explore-run start`): a clean, isolated herdr-app with the mod, real Earful and a
  virtual mic, from the working tree or from a published release installed as a fresh user would. It prints how to drive
  it, take screenshots, record a GIF and speak into the mic. It runs beside the journeys, and `just explore-clean`
  removes it.
- **Real-audio journeys** (`just audio-journey-run`): journeys with real Earful, real models and the virtual mic,
  outside `just check`. A first journey covers setup, the model download, "Try it" with the mic, and text typed into
  a pane. CI runs them on every herdr-voice release candidate, against its published release.
- **Manual test plans that agents run**: Markdown next to the code they test, changed in the same pull request as
  the behaviour. Each case has an id, and either steps with expected results or a link to the journey that
  automates it, so the plans shrink as journeys grow. `plans-check` (in `just check`) checks the format and the
  links. One plan is for release candidates: a fresh user installs the real release zip.
- **Exploratory charters** (`*.charter.md`: mission, timebox, what to report), starting with a UX charter that relies
  on the agent's own taste, not a checklist. Findings become issues or pull request comments. Run reports go in one
  issue per release candidate, never in the repo, and `just plan-report` writes their skeleton.
- **CONTRIBUTING**: a short "Testing" section with pointers, and a line in "Releases": every release candidate gets
  a green real-audio CI run and an agent run of the release-candidate plan and the UX charter, reported in its
  issue.

## Capabilities

### New Capabilities

- `repo/agent-testing`: the virtual mic, the explore sandbox, real-audio journeys and their isolation from the
  regular journeys, manual test plans and their check, charters, and release-candidate reports.

### Modified Capabilities

None. ADR 0018 and "Executable user journeys" (`add-repo-foundation`) stay as they are. The regular journey commands
skipping `*.real.journey.ts` is a scenario of the new capability.

## Impact

- New: `scripts/vmic/` (the mic), `scripts/explore.ts` (built on `scripts/journeys/lib/herdr.ts`), `scripts/plans/`
  (`plans-check`, `plan-report`), a journey option in `scripts/journeys/`, `modules/herdr-voice/tests/plans/`, a
  real-audio journey in `modules/herdr-voice/tests/journeys/`, and a workflow for release candidates.
- Changed: `scripts/dev.ts` (the reaper knows the new processes; `dev-clean` keeps the model cache), the Linux dev
  shell (PulseAudio, ALSA's PulseAudio plugin, espeak-ng), and `check_steps` (`plans-check`).
- Depends on `add-repo-foundation` (runner, dev shell, model cache) and `add-voice-dictation` (the mod, Earful's
  releases).
