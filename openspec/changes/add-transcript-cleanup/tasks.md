# Tasks

## 1. Test set and model choice

- [ ] 1.1 Collect 50 real dictation transcripts (with permission, kept out of the repo unless synthetic) and expected cleanups; add a synthetic subset to `tests/cleanup/`
- [ ] 1.2 Score 3–4 candidate models for faithfulness, filler removal and latency; record the choice and checksum in design.md

## 2. Earful service

- [ ] 2.1 Add the `cleanup` cargo feature with `llama-cpp-2` and the cleanup model catalogue (`earful models install --cleanup`); verify download and checksum
- [ ] 2.2 Implement prompt, decoding limits and the `cleaning` state; test the dictated-instruction and code-words scenarios
- [ ] 2.3 Implement guard rails (timeout, content-word diff) with fallback; test both fallbacks
- [ ] 2.4 Add the remote provider (endpoint, model, key from a named env var); test that no audio and no key is written anywhere
- [ ] 2.5 Store raw, replaced and cleaned text in last.json (0600)

## 3. Mod

- [ ] 3.1 Show the cleaning state in the control; add "Copy original" and the skipped-cleanup note to the popup
- [ ] 3.2 Add the cleanup settings section (on/off, provider, model download, timeout) with a remote badge

## 4. Journeys (ADR 0018)

- [ ] 4.1 Journey J3.1 "turn on cleanup" as Playwright tests in `modules/herdr-voice/tests/journeys/`; paths: local model download, remote provider with the remote badge; regenerate its storyboard
- [ ] 4.2 Journey J3.2 "dictate with cleanup" as Playwright tests in `modules/herdr-voice/tests/journeys/`; paths: cleaned, skipped on timeout, Copy original; regenerate its storyboard
