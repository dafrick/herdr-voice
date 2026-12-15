# 0011. Deliver text through sinks the client chooses

- Status: Accepted
- Date: 2026-12-13
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: `test`, review

## Summary

In the context of clients that put text in very different places, facing that some (a native app) insert text
themselves while others (the herdr-app mod) cannot insert without pressing Enter, we decided that the client picks
a delivery sink when it starts a dictation (`return`, `clipboard` or `herdr-terminal`) and that the service does
the delivery, and not always returning text nor always typing it, to achieve correct insertion for every client,
accepting herdr-specific code inside the service behind one sink.

## Context

A native UI owns its input box and only needs the text back. The herdr-app mod can run commands but has no way to
paste into a terminal without also submitting; herdr-core's API can, through a framed attach and a bracketed
paste. Standalone use (no herdr) needs at least the clipboard. Deliveries must also happen when the client is
gone or busy, for example after the person switched apps.

## Options considered

1. **Always return the text; the client inserts it**: simplest service, but the mod cannot insert safely.
2. **The service always types into a terminal**: wrong for apps with their own input box.
3. **Pluggable sinks chosen per dictation**: each client gets the right path; the service carries the herdr
   code, isolated in one sink.

## Decision

Earful MUST deliver text through a small sink interface (check the target at start, deliver at the end). It has
three sinks: `return` (text to the client that asked), `clipboard`, and `herdr-terminal`. The client MUST name the
sink and target in `dictation.start`. New destinations SHOULD be new sinks, not new clients. Delivery rules that
protect the person are in ADR 0012.

## Consequences

- New destinations (another terminal app, an editor) are new sinks, not new clients.
- Delivery survives the client: the service delivers even if the UI is hidden or closed.
- herdr knowledge lives in the service, but only in this sink; Earful still runs without herdr (no herdr sink).

## Links

- ADR 0006, ADR 0012, `openspec/changes/add-voice-dictation/specs/text-delivery/`.
