# Tasks

Roadmap, not scheduled: start only when the owner schedules this change.

## 1. Sources

- [ ] 1.1 Find how the mod learns the start terminal's working folder and the workspace's agent names (herdr-app mod API or herdr-core); record it in design 2, or ask herdr for it

## 2. Earful service

- [ ] 2.1 Protocol: `dictation.start {hints}` (at most 50 of 80 characters), feature `hints`, CLI `--hint`; regenerate the schema and TS client
- [ ] 2.2 Prompt builder with the token budget and order of design 3; unit tests for the cut, vocabulary never dropped
- [ ] 2.3 Hints held with the session only; test that they appear in no file, log or status
- [ ] 2.4 Model test: word error rate with and without hints on a fixture with project words; silence with hints ends `no_speech`

## 3. Mod

- [ ] 3.1 Gather branch, file names and agent names at start (design 2) with the 200 ms cap; tests on synthetic folders, a non-git folder and a slow command
- [ ] 3.2 Setting "Use project words" in the popup, on by default; off runs no `git`

## 4. Tuning

- [ ] 4.1 Dictate real prompts with and without hints; set the budget and the default; record both in design.md

## 5. Journeys (ADR 0021)

- [ ] 5.1 Journey "project words" as Playwright tests in `modules/herdr-voice/tests/journeys/`; paths: a branch name spelled right, setting off sends no hints
