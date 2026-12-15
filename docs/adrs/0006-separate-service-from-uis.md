# 0006. Separate the dictation service from the UIs

- Status: Accepted
- Date: 2026-12-14
- Authors: @dafrick
- Scope: `**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: review

## Summary

In the context of voice input for herdr-app that should later also work natively in herdr-app, in T3 Code and in
other apps, facing the risk of rebuilding recording and transcription for every app, we decided to build one
UI-agnostic service (Earful) with the herdr-app mod as its first client, to become its own project once a second
UI uses it, and not a herdr-only helper inside the mod, to achieve one engine that every UI shares, accepting two
pieces to install, version and keep compatible.

## Context

The first UI is a herdr-app mod, but it will not be the last: a native herdr-app integration and T3 Code are
already planned. Recording, speech detection, transcription, cleanup, history and stats are the hard and heavy
part. The UI part is small: a button, a meter, some settings. A herdr-app mod also cannot do the heavy part
itself: it runs JavaScript without audio access and cannot paste text without pressing Enter.

## Options considered

1. **Everything in the mod, with small helper scripts**: quickest start, but every new UI starts from zero and
   the helper ends up shaped around herdr-app.
2. **A service with no UI, used by every UI**: one engine, one place for models and settings; costs a
   documented interface and two releases.
3. **A shared library linked into each UI**: no extra process, but each app loads its own model (memory, slow
   first use), and JavaScript UIs cannot link a Rust library easily.

## Decision

Earful MUST NOT know about any UI. Every UI, including the herdr-voice mod, MUST be a client of its public
interface (ADR 0009) and MUST NOT get private shortcuts; anything a UI needs MUST go into the interface for all.
The service owns sessions, settings, models, history and stats; UIs show them and send requests. Only the
herdr-terminal sink (ADR 0011) and the mod MAY know about herdr.

Until a second UI uses it, Earful lives in this repo as a module (ADR 0003). Once a second UI uses it, Earful
SHOULD move to its own repo, with its own name checked for conflicts, and the herdr-voice mod becomes one client
among others.

## Consequences

- A second UI reuses everything except its own drawing.
- Two pieces to install; the mod must make installing Earful one click (ADR 0016).
- The interface must stay stable across versions (ADR 0010).
- Settings changed in one UI apply in all of them, which is what people expect from one dictation tool.
- Keeping Earful in this repo until then keeps protocol changes in one pull request; the move later is planned
  for in ADR 0003.

## Links

- ADR 0003 (modular monolith), `docs/architecture.md`, principles 1, 7 and 10.
