# Tasks

## 1. Earful service

- [ ] 1.1 Protocol: config `stop_after_quiet_s` (0 = off, else 1 to 60), note `stopped_quiet`, feature `stop_on_quiet`; regenerate the schema and TS client
- [ ] 1.2 Silero on the live audio in the `segment` stage with the thresholds of design 2; test on the speech, breathing, typing and fan fixtures
- [ ] 1.3 The quiet clock and the stop (design 3–5): test stop after speech, no stop before the first speech, speech resets the clock, never Enter with send as the default
- [ ] 1.4 With `add-dictation-pause` present: test every row of the table in design 3

## 2. Mod

- [ ] 2.1 Setting "Stop when quiet for" (Off, 1.5, 2, 3, 5, 8 s) in the popup, off by default
- [ ] 2.2 The result notification says "Stopped after quiet" for note `stopped_quiet`; verify with screenshots

## 3. Journeys (ADR 0021)

- [ ] 3.1 Journey "stop when quiet" as Playwright tests in `modules/herdr-voice/tests/journeys/`; paths: turn it on, stop after quiet, off by default
