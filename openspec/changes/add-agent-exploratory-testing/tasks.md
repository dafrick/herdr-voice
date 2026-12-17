# Tasks

Depends on `add-repo-foundation` (runner, dev shell) and `add-voice-dictation` (the mod, Earful's release builds).

## 1. Virtual microphone

- [ ] 1.1 Dev shell: `pulseaudio` and `alsa-plugins`; `scripts/vmic/` with `start`, `stop`, `play`, `env` (design 1), the reaper in `scripts/dev.ts` stops a mic left behind; recipe `vmic`; tests: a clip played into one mic is transcribed by a release build of Earful, a second mic stays silent, nothing touches the user's sound server
- [ ] 1.2 The release tarball runs in the mic's environment on NixOS (`LD_LIBRARY_PATH` from the dev shell); test
- [ ] 1.3 `vmic say`: the dependency assessment for piper (or espeak-ng) and its voice (ADR 0020), the voice in the checksummed cache with its licence recorded; then `say`; test that a spoken sentence is transcribed with its key words

## 2. Explore sandbox

- [ ] 2.1 `Herdr.attach(name)` in `scripts/journeys/lib/herdr.ts`, so a script drives a running sandbox; test
- [ ] 2.2 `just explore [--release <tag>]`, `explore-do`, `explore-shot`, `explore-record`, `explore-stop` (design 4); the printed guide; tests: from the working tree, from a release zip, beside `journey-check`, nothing left after stop or `dev-clean`

## 3. Real-audio journeys

- [ ] 3.1 Journey option `earful: "real"`: `*.real.journey.ts` skipped by `journey-run` and `journey-check`, a virtual mic per sandbox, a release build of Earful served to the mod's setup, output to `.dev/journeys/real/`, the model cache (design 3); recipe `journey-real`; runner tests
- [ ] 3.2 `modules/herdr-voice/tests/journeys/setup.real.journey.ts`: setup, Earful install, model download, "Try it" with the mic, the clip's words in a pane, unsent
- [ ] 3.3 Workflow running `journey-real` on `*-rc.*` tags and by hand, with the model cache; in the `actions-check` rules

## 4. Plans and charters

- [ ] 4.1 `scripts/plans/` with `plans-check` in `check_steps` (design 5, charters in design 6), its failing fixtures, and `scripts/plans/README.md` (the format, nothing else)
- [ ] 4.2 `modules/herdr-voice/tests/plans/`: `release-candidate.md`, and plans for the cases the journeys do not cover yet, each linked to its journey where one exists
- [ ] 4.3 `ux.charter.md` (design 6)
- [ ] 4.4 `just plan-run <plan> [--release <tag>]`: skeleton, the `release-candidate` issue found or opened, the command to post; tests with a fake `gh`

## 5. Trial run

- [ ] 5.1 An agent that has not seen the owner's findings runs `ux.charter.md` on `herdr-voice-v0.1.0-rc.1` with `just explore --release` and files its findings
- [ ] 5.2 Compare with the owner's findings on rc.1 and post caught / missed / new in the rc.1 issue: palette entries named "Dictation" instead of "Voice"; the Earful install not saying why it is needed; "Try it" not using the mic; no clear Done; text too small; no feedback on Copy or Save; the model cannot be changed; language as free text; "Remove the mic" failing with no way back; no way to run setup again; no feedback when the mic was removed; settings lost without saving; "Discarded" shown when Earful died
- [ ] 5.3 Improve the charter once from 5.2 (still no checklist), then run it and the release-candidate plan on rc.2, with `journey-real`, reported in the rc.2 issue

## 6. Docs

- [ ] 6.1 CONTRIBUTING: a short "Testing" section (unit tests, journeys, real-audio journeys, plans and charters run by agents) pointing to `scripts/plans/README.md`, the journeys READMEs and `just help`; in "Releases", one line: every release candidate gets `just journey-real` and an agent run of the release-candidate plan, reported in its issue

## 7. Archive

- [ ] 7.1 Archive the change (`openspec archive add-agent-exploratory-testing --yes`)
