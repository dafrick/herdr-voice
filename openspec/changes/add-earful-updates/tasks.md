# Tasks

- [ ] 1.1 Use `earful service stop` for the restart; test with an active and a queued session
- [ ] 1.2 Versioned folders `bin/<version>/` and the `current` link; keep one previous version
- [ ] 1.3 Mod: compare installed version with the lock file on start; download, verify, switch, request `service.stop`
  - Partly done in `add-voice-dictation` 7.17: `compareVersions`, `updateEarful` (install, switch, then `service
    stop --json`, read) and `EarfulUpdate`, with "Update Earful" in setup and the settings. That update is asked
    for, not run in the background; 1.3 makes it happen without asking. 1.1 still needs its tests with an active
    and a queued session.
- [ ] 1.4 Rollback: if the new version fails `earful version --json`, switch back and tell the person
- [ ] 1.5 Format versions and migrations for config, history and stats, with backups; refuse to rewrite newer files
- [ ] 1.6 Setup message for a too-old PATH install with "Use the bundled copy"
- [ ] 1.7 Handle `protocol_too_old` (switch to the pinned copy once idle) and `protocol_too_new` ("Update herdr-voice")

## 2. Journeys (ADR 0021)

- [ ] 2.1 Journey J7.1 "Earful updates with the mod" as Playwright tests in `modules/herdr-voice/tests/journeys/`; paths: update while recording, failed start and rollback, `protocol_too_old`, `protocol_too_new`
