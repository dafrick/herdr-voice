# 0015. Build the engine as a staged pipeline over a list of sessions

- Status: Accepted
- Date: 2026-12-13
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: `test`, review

## Summary

In the context of an engine that starts simple (one dictation, transcribed at the end) but will gain pauses,
cleanup, a processing queue and possibly chunked transcription, facing rewrites of the engine and breaking
protocol changes for each, we decided to build capture, splitting, transcription, cleanup and delivery as separate
stages keyed by session id, and to describe sessions as a list in the protocol from the start, and not one linear
function with a single state field, to achieve features that slot in as stage changes, accepting a little more
structure in the first version than it strictly needs.

## Context

Change 1 needs only: record, stop, transcribe everything, deliver. But planned changes need more: pauses mark
quiet stretches (change 2), cleanup runs after transcription (change 3), a new dictation may record while earlier
ones are processed (change 6), and transcribing chunks during recording would shorten the wait at finish (deferred,
see the research note). Each would otherwise reshape the engine and the published state.

## Options considered

1. **One function per dictation and a single `state` field**: simplest now; each later feature rewrites it and
   changes the protocol.
2. **Stages over channels, sessions as a list**: slightly more code now; later features replace or add a stage.

## Decision

- The engine MUST be built as stages (capture → segment → transcribe → replace → cleanup → deliver) that pass
  messages keyed by session id.
- The published state MUST be `{sessions: [...]}` from the start, with one entry per dictation, even while change 1
  allows only one session at a time with one segment per recording.
- At most one session MUST record at a time (there is one microphone).
- Chunked transcription, if added, SHOULD replace the `segment` stage and let `transcribe` start before the
  recording ends, with memory bounded to the open chunk.

## Consequences

- Pause, cleanup, queueing and chunking change the engine's insides, not the protocol.
- Clients handle a list from day one, even while it holds at most one item.
- Tests exercise stages separately with recorded audio.

## Links

- ADR 0010, `docs/research/chunked-transcription.md`, `openspec/changes/add-send-immediately/`.
