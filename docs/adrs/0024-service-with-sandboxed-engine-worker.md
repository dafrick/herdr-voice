# 0024. Run Earful as one on-demand service per user, with the speech engine in a sandboxed worker

- Status: Accepted
- Date: 2026-12-26
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: isolate-speech-engine
- Supersedes: [0007](0007-on-demand-background-service.md)
- Overrides: none
- Enforced by: `deps-check`, `test`, review

## Summary

In the context of a per-user dictation service that holds the token, keyring and terminals and runs a
young C++ speech engine, facing bugs that could reach the person's data and aborts that stop every session,
we decided to keep one on-demand service per user and run the engine only in a worker process it starts, confined
by the operating system, and not in the service nor in a process per dictation, to achieve a crash that costs one
dictation and a bug that reaches nothing outside the worker, accepting a second process to build, start and keep in
step.

## Context

ADR 0007 made Earful one background process per user, started on demand and gone when idle, so a model stays warm
during a burst of dictations and costs nothing afterwards. That still holds.

Since then the speech engine changed to transcribe.cpp (ADR 0022): a large C++ code base that one person writes,
with no fuzzing, run on model files and through GPU drivers. Its audit found the loaders Earful uses hardened, but
`abort()` calls remain in ggml, and the newer model formats are less hardened. Inside the service, an abort stops
every session of every client, and a memory bug runs with everything the service can reach: the connection token,
the keyring that unlocks history, the sinks that type into terminals, and the network. ADR 0022 asked for the
engine to move into a process of its own before Earful loads any model beyond the catalogue's.

Linux offers confinement an unprivileged process can apply to itself: no-new-privileges, seccomp system call
filters on every supported kernel, and Landlock file and network rules on newer ones. macOS and Windows have their
own mechanisms.

## Options considered

1. **Keep the engine in the service** (ADR 0007 as it is): simplest and fastest, but every engine bug is a service
   bug, and no model beyond the catalogue can ever be loaded safely.
2. **A process per dictation**: strong isolation, but loads the model on every dictation, which ADR 0007 rejected.
3. **A long-lived worker the service owns, confined**: the model stays warm in the worker; a crash costs the
   dictation it was running; the worker can reach only what transcription needs. Costs a second executable, a
   small internal protocol and its limits.
4. **An external sandbox tool** (bubblewrap, firejail, systemd) around the worker: not installed everywhere, often
   blocked by user namespace limits, and one more program to trust.

## Decision

**The service** (restated from ADR 0007):

- Earful MUST run as at most one service process per user, started by the first client request that needs it and
  guarded by a file lock so concurrent starts end with one instance.
- Only requests that need the service MUST start it. Commands that only read MUST NOT start it; they report that
  it is not running.
- A stop request MUST stop the service once active and queued sessions finish, or, if asked, cancel them and stop
  at once; either way it closes its connections and removes its connection file and lock.
- After a configurable idle time with no session, it MUST release its models and exit. Connected clients do not
  keep it running; it closes their connections (ADR 0009). While history is unlocked with a passphrase, it SHOULD
  stay, without models, until the unlock expires.
- Clients MUST treat a closed connection during a session as a crash of that session. A connection file left by a
  crashed service MUST be ignored and replaced when its lock is free.
- Audio capture MUST start before the model has loaded, so a cold start does not lose speech.

**The speech engine worker:**

- The speech engine MUST run only in worker processes that the service starts and owns. The service MUST NOT link
  the engine or any copy of ggml. A worker MUST NOT outlive the service, and MUST be stopped with it.
- A worker SHOULD stay running across dictations, so its model stays loaded, and MUST release it when the service
  goes idle.
- The service MUST treat everything a worker sends as untrusted input: bounded in size and checked before use.
- A worker that crashes or stops answering MUST cost at most the dictation it was running. The service MUST end
  that dictation with an outcome that says so, keep its other sessions and connections, and start a new worker when
  one is next needed, backing off when crashes repeat.
- A worker MUST read only model files the service has checked, handed over as open files.
- The service MUST NOT be readable or traceable by its workers: they MUST NOT reach its memory, its files or its
  connections.
- On Linux a worker MUST confine itself before it reads a model or audio, and before any driver code runs: no
  inherited files, no new privileges, no network, no keyring, no other programs or processes, no signals to other
  processes, no core dumps, and no access to the runtime folder or the person's files beyond the model files and
  what the GPU needs. Where the kernel lacks a mechanism for part of this, the worker MUST apply the rest and say
  what it lacks; the parts every supported kernel has are required. A worker whose file reads cannot be confined
  MUST NOT be able to write, create or change any file.
- A model that is not in Earful's catalogue, or in a format the catalogue does not ship, MUST NOT be loaded by a
  worker that lacks filesystem confinement. On an OS where Earful has no confinement yet, the worker still runs as
  a separate process, and such models MUST NOT be loaded there.
- Confinement MUST use the operating system's own mechanisms through maintained libraries (ADR 0005), not a
  sandbox of our own making.
- The interface between service and worker MUST feed a job incrementally, so chunked and streaming
  transcription (ADR 0015) need no new interface.
- The service MUST supervise its workers itself (start, restart with backoff, kill on a hang); Earful MUST NOT
  need a process manager for them.
- Cleanup models, when they run locally, SHOULD follow the same pattern in a worker of their own
  (`add-transcript-cleanup` decides).

## Consequences

- An engine abort or a driver crash costs one dictation, not every client's session.
- A bug in the engine reaches only what the worker can: no token, keyring, history, sinks or network.
- GGUF, streaming and person-supplied models become possible, under ADR 0022's other conditions.
- Two executables per release, kept in step by version; only the worker needs CPU and GPU builds.
- A little more start-up work and a copy of each recording across the process boundary.
- On Linux kernels without filesystem confinement, a compromised worker can read the person's files; its only way
  out is the transcript, bounded by a tight text-per-second limit, and it cannot change any file or reach the
  service; such systems load only catalogue models, on the CPU.
  Other OSes have no confinement until a change adds it, and also load only catalogue models.
- GPU drivers differ in what they need; a driver that cannot run confined falls back to the CPU.

## Links

- ADR 0005, ADR 0007 (superseded), ADR 0009, ADR 0013, ADR 0015, ADR 0022, ADR 0023, ADR 0025.
- `openspec/changes/isolate-speech-engine/` (design, spec, tasks).
- `modules/earful/supply-chain/reviews/speech.md` (remediation 6), issue #99.
