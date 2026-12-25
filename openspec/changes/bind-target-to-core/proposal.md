# Proposal

## Why

A dictation's target is only a herdr terminal id (`t7`, or `box/t7`). Earful's `herdr-terminal` sink reaches
herdr-core through `hc connect` with the service's own environment, so it finds the core of the herdr session that
first started Earful. When the person runs a second herdr session (another `HC_SESSION`, another socket), a
dictation started there is delivered to `t7` in the first session's core: text lands in a terminal the person never
picked, and the check at the start passes when that core happens to have a live `t7`. A security review asked to
bind the target to the session the client is in.

## What Changes

- Protocol 1.5.0 (additive): `Target` gets an optional `core`, the herdr-core the client's terminal belongs to:
  `{socket}`, the path of that core's client socket.
- Earful's `herdr-terminal` sink reaches the core a target names, and only after checking that the socket is one of
  the person's own (owned by Earful's user, in a folder no one else can write). A target whose core it cannot use is
  refused at `dictation.start` (`target_not_found`), and at delivery falls back to the clipboard (`target_gone`), as a
  vanished terminal does today.
- A target without `core` keeps today's behaviour, so 1.0 to 1.4 clients keep working.
- The mod sends `core` for every herdr target once the service speaks 1.5: it asks its own herdr which core it uses.
- Later, once the mod and the CLI send it, a release may refuse a herdr target without `core`; not in this change.

## Capabilities

### New Capabilities

- `earful/target-core`: a herdr target names its core, and Earful delivers only there.

### Modified Capabilities

None.

## Impact

`earful-proto` (`Target.core`, protocol 1.5.0), the schema and clients, `sink/herdr/` (connector per target, the
socket check), the session's start check, the mod's target (`lib/control.js` and where it builds targets), the
CLI's `--terminal` (`HC_SOCKET` from its own environment), journeys with two cores. Released with the next Earful
and the mod release that pins it. More than a day of work, so this pull request is the design only.
