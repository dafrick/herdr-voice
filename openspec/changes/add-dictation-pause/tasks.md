# Tasks

## 1. Earful service

- [ ] 1.1 Add state `paused`, `paused_total_ms`, `speech_ms`, outcome `kept_paused_timeout` and feature `pause` to `earful-proto`; regenerate the schema and TS client
- [ ] 1.2 Speech detector in the `segment` stage (energy with adaptive floor); test on recorded speech, breathing and keyboard fixtures
- [ ] 1.3 Pre-roll ring buffer of 1 s; drop quiet audio while paused; test that the first syllable after a pause is kept
- [ ] 1.4 Limit counts kept audio only; test the 2 min + 10 min quiet case
- [ ] 1.5 Segment marks at each pause; join rule at finish; test transcript joins
- [ ] 1.6 Pause limit (10 min) → transcribe, keep, `kept_paused_timeout`

## 2. Mod

- [ ] 2.1 Small paused state "Speak to resume" with hover × and ■; animate expanded ⇄ small; verify with screenshots
- [ ] 2.2 Setting "Pause when quiet for" (Off, 2, 3, 5, 8 s) in the popup
- [ ] 2.3 "Paused too long · text kept" notification with Copy

## 3. Tuning

- [ ] 3.1 Dictate real prompts with pauses; pick the default quiet time and the line-break threshold; record both in design.md

## 4. Journeys (ADR 0018)

- [ ] 4.1 Journey J2.1 "going quiet and speaking again" as Playwright tests in `modules/herdr-voice/tests/journeys/`; paths: pause after quiet, resume on speech, finish while paused, pause limit; regenerate its storyboard
