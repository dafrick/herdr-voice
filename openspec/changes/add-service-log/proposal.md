# Proposal

## Why

The service logs what it does and why things fail: the build it chose, a GPU crash, a sandbox it could not apply,
a microphone that failed, the error that stopped it from starting. Those lines go to its stderr. When the
herdr-voice mod or any client starts Earful, `earful service connect` sends that stderr to `/dev/null`
(`client.rs`), so the lines are lost. The docs and messages that say "its log says so" are not true for most
people, and a bug report has nothing to go on.

## What Changes

- **A log file.** The service writes every line it logs to `$XDG_STATE_HOME/earful/earful.log`
  (`~/.local/state/earful/earful.log` by default), with the time in front, and also to its stderr as today. This
  holds however the service started. The file is 0600 in a 0700 folder. It is capped at 1 MiB: past that it moves
  to `earful.log.1`, which replaces the older one.
- **Nothing private in it.** No dictated text, no token and no audio, as for stderr today (ADR 0013). A test runs
  dictations and checks this. A panic is logged only with where it happened, never with its message.
- **Where it is.** `earful version --json` has `log`, the file's path, so the mod and people can find it. The
  service also logs when it stops and why it could not start.
- **Uninstall.** When the person asks the mod's uninstall to delete Earful's data, it also deletes the log folder.
- **Docs.** Earful's README says where the log is (in #245, beside the sandbox it mentions).

## Capabilities

### New Capabilities

- `earful/service-log`: where the service's log is, what it may hold, and how big it gets.

### Modified Capabilities

- `herdr-voice/herdr-app-ui`: uninstall also deletes Earful's log folder when asked to delete its data (an added
  requirement, since `add-uninstall` is not archived yet).

## Impact

- Earful: `src/log.rs` (new), the log lines in `serve.rs`, `server.rs`, `session/`, `audio/`, `models/download.rs`
  and `worker/`, and `cli.rs` (`version`).
- The mod: `lib/uninstall.js`, `lib/earful.js` (`stateHome`), `uninstall-dialog.js`.
- Earful's README, change log and tests.
- ADR 0013 holds: the log stays on the machine, in a file only the person can read, without text or audio.
