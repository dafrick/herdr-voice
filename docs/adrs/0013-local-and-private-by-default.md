# 0013. Keep dictation local and private by default

- Status: Accepted
- Date: 2026-12-13
- Authors: @dafrick
- Scope: `**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: `test`, review

## Summary

In the context of a tool that listens to people's voices while they work, facing the privacy cost of cloud speech
services and of storing recordings, we decided that audio never leaves the machine and is never written to disk,
that text leaves only through a remote cleanup the person turns on, and that there is no telemetry, and not cloud
transcription nor usage analytics sent home, to achieve a tool people can trust with their work, accepting slower
or less accurate results on weak machines.

## Context

Prompts to coding agents contain code, company names and secrets. Many cloud dictation tools upload audio. Local
Whisper models are good enough for dictation on most recent machines, and a GPU helps (ADR 0017). Later changes add
an optional language-model cleanup, history and stats, each of which could leak data if done carelessly.

## Options considered

1. **Cloud speech-to-text by default**: best accuracy on weak machines, but audio leaves the machine.
2. **Local by default, cloud as opt-in**: private unless the person chooses otherwise.
3. **Local only, forever**: simplest promise, but rules out remote cleanup for people who want it.

## Decision

- Transcription MUST happen on the person's machine only.
- Audio MUST stay in memory and be dropped after transcription; it MUST NOT be stored.
- Earful MUST download only models, from a fixed, checksummed catalogue.
- A remote cleanup provider MUST be off by default. Turning it on MUST show what is sent (text only, never audio)
  and needs the person's own key.
- History and stats MUST stay on the machine, encrypted (ADR 0005) in files only the person can read, with
  retention limits and off switches.
- Earful MUST NOT send telemetry.
- Every change that stores or sends data MUST state how it meets this record.

## Consequences

- Works offline after the model download.
- People on slow CPUs get slower or smaller models; the setup offers sizes.

## Links

- ADR 0005, ADR 0014, `openspec/changes/add-transcript-cleanup/`, `openspec/changes/add-dictation-history/`.
