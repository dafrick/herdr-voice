# Tasks

## 1. Earful service

- [ ] 1.1 Write stats records on finish (no text, no target); test the record contents
- [ ] 1.2 Record `copied` from copy actions; test that a second copy is not counted twice
- [ ] 1.3 Implement `stats --json --range day|week|month` with buckets, wpm and time saved; test the formula examples from the spec
- [ ] 1.4 Implement 12-month pruning, clear and off; test that clearing history keeps stats

## 2. Mod

- [ ] 2.1 Add the Analytics view (range switch, bar chart, wpm, time saved with its typing speed); verify with seeded stats
- [ ] 2.2 Add the typing speed and stats on/off settings

## 3. Journeys (ADR 0018)

- [ ] 3.1 Journey J5.1 "see your numbers" as Playwright tests in `modules/herdr-voice/tests/journeys/`; regenerate its storyboard
- [ ] 3.2 Journey J5.2 "clear or turn off stats" as Playwright tests in `modules/herdr-voice/tests/journeys/`; regenerate its storyboard
