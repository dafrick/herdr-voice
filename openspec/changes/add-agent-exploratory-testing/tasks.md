# Tasks

Each task writes its failing test first, then the code that makes it pass. Depends on `add-repo-foundation`
(runner, dev shell, model cache) and `add-voice-dictation` (the mod, Earful's releases).

## 1. Virtual microphone

- [ ] 1.1 The minimum mic (design 1): first a test that plays `en-raven.wav` into a started mic and finds its key words in a release build of Earful's transcript, then `scripts/vmic/` start, play and stop, and PulseAudio and `alsa-plugins` in the Linux dev shell
- [ ] 1.2 The environment contract: `ALSA_CONFIG_PATH`, not HOME; dev-shell libraries only where the system has no `libasound.so.2`; a clear refusal when no pulse plugin is found; tests on NixOS with the release tarball and with a long working-tree path
- [ ] 1.3 Isolation: tests that a second mic records silence and that the user's sound server is never touched; the socket in a 0700 runtime folder, no TCP
- [ ] 1.4 Cleanup: `HV_VMIC` on every process the mic starts and the reaper in `scripts/dev.ts` matching it; tests that stop, and `dev-clean` after a SIGKILL, leave no sound server, player or folder
- [ ] 1.5 A CI smoke test, in `just test` on the Ubuntu runner: a clip played into the mic is read back through ALSA, not silent; if the image lacks `libasound2-plugins`, the `apt-get install` exception of design 1, commented in the workflow
- [ ] 1.6 `say` with espeak-ng in the Linux dev shell; a test that a spoken sentence is transcribed with its key words
- [ ] 1.7 On macOS, recipes that need the mic stop and say to use the dev container; a test

## 2. Explore sandbox

- [ ] 2.1 `Herdr.attach(name)` in `scripts/journeys/lib/herdr.ts`, so a script drives a running sandbox; test first
- [ ] 2.2 `just explore-run start` from the working tree (the recipe forwards to `scripts/explore.ts`) and `just explore-clean`; tests first: it starts, prints its guide, and leaves nothing behind
- [ ] 2.3 `explore-run start --release <tag>`: the mod from the release zip, Earful by its setup; a test against a local copy of a release
- [ ] 2.4 `just explore-run <name> <command>` and its `--help`: drive, screenshot, GIF recording, `play` and `say`; tests
- [ ] 2.5 Extend `scripts/journeys/isolation-check.ts`: two explore sandboxes with mics beside a journey run share nothing

## 3. Real-audio journeys

- [ ] 3.1 The journey option `earful: "real"` and `*.real.journey.ts`: first a runner test that `journey-run` and `journey-check` never run such a file, then `just audio-journey-run`, a mic per sandbox, Earful served to the mod's setup, output to `.dev/journeys/real/`
- [ ] 3.2 Models from `model-test`'s cache, `--download` for the setup path, filling the cache on a miss; `dev-clean` keeps `.dev/cache/`; tests
- [ ] 3.3 `modules/herdr-voice/tests/journeys/setup.real.journey.ts`: setup, Earful install, the model, "Try it" with the mic, the clip's words in a pane, unsent
- [ ] 3.4 The workflow (design 3): `workflow_run` after "herdr-voice release" succeeds for a `herdr-voice-v*-rc.*` tag, `audio-journey-run --release <tag> --download`, the model cache restored only; within `actions-check`'s rules
- [ ] 3.5 Measure the job on a release-candidate tag (or a dispatch against the latest one): budget about 15 minutes, trim the journeys if it takes more than about 20

## 4. Plans and charters

- [ ] 4.1 `plans-check` in `check_steps`: its failing fixtures first (bad id, reused id, prefix clash, steps beside a link, missing journey, charter section missing), then `scripts/plans/` and `scripts/plans/README.md` (the format, nothing else)
- [ ] 4.2 `modules/herdr-voice/tests/plans/`: `release-candidate.md`, and plans for the cases the journeys do not cover yet, each linked to its journey where one exists
- [ ] 4.3 `ux.charter.md`, briefed as the rc.1 trial was (design 6, 7)
- [ ] 4.4 `just plan-report <plan> [--release <tag>]`: tests with a fake `gh` first, then the skeleton and the `release-candidate` issue found or opened

## 5. Review and docs

- [ ] 5.1 Security review of the new tooling (ADR 0005): the processes it starts and reaps, the sound server's socket and folder, release tarballs and zips it downloads and runs, what it writes in `.dev/` and `/tmp`
- [ ] 5.2 CONTRIBUTING: a short "Testing" section (unit tests, journeys, real-audio journeys, plans and charters run by agents) pointing to `scripts/plans/README.md`, the journeys READMEs and `just help`; in "Releases", one line: every release candidate gets a green real-audio CI run and an agent run of the release-candidate plan and the UX charter, reported in its issue. The first such run is on the next release candidate after this change lands, as part of releasing

## 6. Archive

- [ ] 6.1 Archive the change (`openspec archive add-agent-exploratory-testing --yes`)
