# Proposal

## Why

Earful runs in the background and may be installed by the mod, by Nix or by hand. Updating it must never cut off a
dictation, never leave the mod talking to a service that is too old, and never lose config, history or stats when
their formats change. The base change installs Earful once; nothing says how it moves forward.

## What Changes

- **Mod-installed Earful** is updated together with the mod: a new `earful.lock.json` makes the mod download and
  verify the new release into `bin/<version>/`, switch the `current` link, and ask the running service to exit
  when idle. The next dictation starts the new version. The previous version is kept for one rollback.
- **PATH-installed Earful** (Nix, Homebrew, cargo) is updated by its package manager. When it is too old for the
  mod, setup says so and offers to use the mod's own copy instead.
- **Protocol mismatch:** the service speaks one major version only (ADR 0010). When `hello` fails, the mod
  upgrades: it switches to its own pinned copy if that fits, or asks the person to update herdr-voice.
- **Graceful restart:** `earful service stop` (from the first change) waits for active and queued sessions to finish.
- **File formats** for config, history and stats carry a version and are migrated forward on first start of a new
  version, with a backup of the old file. A newer file is never rewritten by an older Earful.
- **Models** are never replaced silently; the popup marks a newer recommended model.
- The control shows nothing for a successful update; the popup's About line names the version.

Depends on `add-voice-dictation`.

## Capabilities

### New Capabilities

- `herdr-voice/earful-updates`: the mod updating the Earful it installed and restarting it safely.
- `earful/file-migration`: Earful migrating its config, history and stats forward.

## Impact

- Protocol additions: `hello` reply gains `install: "mod"|"path"|"other"`.
- Earful: versioned file headers and migrations; stop once idle through `service.stop`.
- Mod: version check on start, background download, rollback on a failed start.
