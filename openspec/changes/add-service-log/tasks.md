# Tasks

Section 1 is one pull request; section 2 is the archive pull request.

## 1. The log file

- [x] 1.1 Failing tests first: the log's folder, modes, refusal of a shared folder or a linked file, the time in
  front and the move at the cap (`log.rs`); a service started by `service connect` logs where it listened and that
  it stopped (`tests/service.rs`); `version --json` names `log`; the log after dictations holds no dictated word
  and no token (`tests/sessions.rs`); uninstall deletes the log folder (`uninstall.test.ts`)
- [x] 1.2 `log.rs`, every service log line through `log::line`, a panic's location, the stop and failure lines, and
  `version`'s `log` (design 1 to 3)
- [x] 1.3 The mod's uninstall deletes the log folder (design 4)
- [x] 1.4 Earful's README and change log: in #245, beside the sandbox they describe

## 2. Archive

- [ ] 2.1 Archive the change
