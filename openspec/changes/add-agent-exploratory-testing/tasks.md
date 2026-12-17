# Tasks

Depends on `add-repo-foundation` (runner, dev shell) and `add-voice-dictation` (the mod, Earful's release builds).

## 1. Virtual microphone

- [ ] 1.1 Dev shell: `pulseaudio` and `alsa-plugins`; `scripts/vmic/` with `start`, `stop`, `play`, `env` (design 1), the reaper in `scripts/dev.ts` stops a mic left behind; recipe `vmic`; tests: a clip played into one mic is transcribed by a release build of Earful, a second mic stays silent, nothing touches the user's sound server
- [ ] 1.2 The release tarball runs in the mic's environment on NixOS (`LD_LIBRARY_PATH` from the dev shell); test
- [ ] 1.3 `vmic say` with espeak-ng in the dev shell; record it as a dev-shell tool in ADR 0020's lowest tier; test that a spoken sentence is transcribed with its key words

## 2. Explore sandbox

- [ ] 2.1 `Herdr.attach(name)` in `scripts/journeys/lib/herdr.ts`, so a script drives a running sandbox; test
- [ ] 2.2 `just explore [--release <tag>]`, `explore-do`, `explore-shot`, `explore-record`, `explore-stop` (design 4); the printed guide; tests: from the working tree, from a release zip, beside `journey-check`, nothing left after stop or `dev-clean`

## 3. Real-audio journeys

- [ ] 3.1 Journey option `earful: "real"`: `*.real.journey.ts` skipped by `journey-run` and `journey-check`, a virtual mic per sandbox, a release build of Earful served to the mod's setup, output to `.dev/journeys/real/`, the model cache and `--download` (design 3); recipe `journey-real`; runner tests
- [ ] 3.2 `modules/herdr-voice/tests/journeys/setup.real.journey.ts`: setup, Earful install, model download, "Try it" with the mic, the clip's words in a pane, unsent
- [ ] 3.3 Workflow running `journey-real` on `*-rc.*` tags and by hand, with the model cache; in the `actions-check` rules
- [ ] 3.4 Measure the job's time on an rc tag; budget about 15 minutes, trim the journeys if it takes more than about 20

## 4. Plans and charters

- [ ] 4.1 `scripts/plans/` with `plans-check` in `check_steps` (design 5, charters in design 6), its failing fixtures, and `scripts/plans/README.md` (the format, nothing else)
- [ ] 4.2 `modules/herdr-voice/tests/plans/`: `release-candidate.md`, and plans for the cases the journeys do not cover yet, each linked to its journey where one exists
- [ ] 4.3 `ux.charter.md`, briefed as the rc.1 trial was (design 6, 7)
- [ ] 4.4 `just plan-run <plan> [--release <tag>]`: skeleton, the `release-candidate` issue found or opened, the command to post; tests with a fake `gh`

## 5. First charter run

- [ ] 5.1 Run `ux.charter.md` and the release-candidate plan on `herdr-voice-v0.1.0-rc.2` with `just explore --release`, together with `journey-real` and `journey-real --download`, reported in the rc.2 issue

## 6. Docs

- [ ] 6.1 CONTRIBUTING: a short "Testing" section (unit tests, journeys, real-audio journeys, plans and charters run by agents) pointing to `scripts/plans/README.md`, the journeys READMEs and `just help`; in "Releases", one line: every release candidate gets `just journey-real` and an agent run of the release-candidate plan and the UX charter, reported in its issue

## 7. Archive

- [ ] 7.1 Archive the change (`openspec archive add-agent-exploratory-testing --yes`)
