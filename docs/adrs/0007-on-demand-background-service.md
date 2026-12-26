# 0007. Run Earful as an on-demand, per-user background process

- Status: Superseded by [0024](0024-service-with-sandboxed-engine-worker.md)
- Date: 2026-12-14
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: `test`, review

## Summary

In the context of a dictation engine shared by several apps, facing slow model loading and the wish to cost
nothing when unused, we decided to run Earful as one background process per user that starts on the first
request and exits after an idle time, and not one process per dictation nor an always-on system service, to
achieve fast repeat dictations and no idle cost without any setup, accepting a slower first dictation after idle
and the care needed to start exactly one instance.

## Context

Loading a Whisper model takes from a fraction of a second to several seconds and uses 100 MB to over 1 GB of
memory. People dictate in bursts: several prompts in a few minutes, then nothing for an hour. Several apps may
use Earful at once. We do not want people to set up systemd units or launch agents, and we must work on Linux
first and macOS and Windows later.

## Options considered

1. **A new process for every dictation**: simplest, but loads the model every time and cannot share state
   between apps.
2. **An always-on service** (systemd user unit, launchd agent): model always warm, but needs per-OS setup and
   holds memory all day.
3. **Started on demand, exits when idle**: warm during a burst, gone afterwards, no setup; needs a lock so only
   one starts.

## Decision

- Earful MUST run as at most one process per user, started by the first client request that needs it (the CLI
  starts `earful serve` in the background when no service answers) and guarded by a file lock so concurrent starts
  end with one instance.
- Only requests that need the service MUST start it. Commands that only read MUST NOT start it; they report that
  it is not running.
- A stop request MUST stop the service once active and queued sessions finish, or, if asked, cancel them and stop
  at once. Either way it closes its connections and removes its connection file and lock.
- After a configurable idle time with no session, it MUST release its models and exit. Connected clients do not
  keep it running; it closes their connections (ADR 0009).
- While history is unlocked with a passphrase (ADR 0005), the process SHOULD stay, without models, until the unlock
  expires, so idle exit never cuts an unlock short.
- Clients MUST treat a closed connection during a session as a crash of that session. A connection file left by a
  crashed service MUST be ignored and replaced when its lock is free.
- Audio capture MUST start before the model has loaded, so a cold start does not lose speech.

## Consequences

- No install step beyond the binary; works the same on every OS.
- The first dictation after idle waits for the service and model.
- People who want it always warm can raise the idle time; an optional systemd unit can come later.
- Clients must cope with the service appearing and disappearing.

## Links

- ADR 0009, `docs/architecture.md` §5.
