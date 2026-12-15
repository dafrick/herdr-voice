# Tasks

## 1. Earful service

- [ ] 1.1 Implement the history store (daily JSONL, 0600/0700, append on finish, skip cancel and no speech); test permissions and the skip cases
- [ ] 1.2 Encrypt entries with `age::pq` per design 4 (key pair on first use, private key in the keyring or a passphrase-encrypted file, 15-minute unlock, recovery key); test that files hold no plain text, that writing works while locked and that a wrong passphrase fails cleanly
- [ ] 1.2a `cargo vet` audits for `age`, `age-core` and `hpke`
- [ ] 1.3 Implement retention (7, 30, off) and pruning on session start and list; test the 31-day case
- [ ] 1.4 Add `history list|copy|insert|delete|clear`; test that delete removes the text from disk
- [ ] 1.5 Update the privacy test from the base change for the new rule

## 2. Mod

- [ ] 2.1 Add the History view (day groups, filter, Copy, Copy original, Insert, Delete) loaded on open; verify with 200 entries
- [ ] 2.2 Add the retention setting with the off confirmation

## 3. Journeys (ADR 0018)

- [ ] 3.1 Journey J4.1 "find, compare and reuse a dictation" as Playwright tests in `modules/herdr-voice/tests/journeys/`; paths: filter, Copy, Copy original, Insert into a closed pane; regenerate its storyboard
- [ ] 3.2 Journey J4.2 "delete, clear, retention, off" as Playwright tests in `modules/herdr-voice/tests/journeys/`; regenerate its storyboard
