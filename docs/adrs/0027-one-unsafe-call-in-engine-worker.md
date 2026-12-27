# 0027. Allow the engine worker one unsafe call, to close inherited descriptors

- Status: Accepted
- Date: 2026-12-27
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: isolate-speech-engine
- Supersedes: none
- Overrides: [0005](0005-security-first.md)
- Enforced by: `lint-check`, `suppress-check`, review

## Summary

In the context of the sandboxed engine worker (ADR 0024), which must close every descriptor it inherits before it
does anything else, facing a close by number that the standard library and rustix offer only through `unsafe`
code, we decided to let the worker's package make that one call through `libc`, under `deny(unsafe_code)` with a
single allowed function, and not to add a crate with a safe close nor keep `forbid(unsafe_code)` there, to achieve
the close with no new dependency to audit, accepting one `unsafe` block of our own that a check keeps alone.

## Context

ADR 0005 says Rust code outside the model and audio bindings MUST use `#![forbid(unsafe_code)]`. The engine worker
(ADR 0024, ADR 0025) is not a binding: transcribe-cpp holds the engine's bindings. But the worker's first act is to
close every descriptor above standard error that leaked into the service from C libraries, so the engine never
holds them. The kernel does that in one call, `close_range`. Neither the standard library nor rustix closes a
descriptor by its number without `unsafe` code, because a number closed behind Rust's back can belong to an owned
descriptor that is later closed again.

The call is sound when it is the worker's first step, in its only thread, before any code holds an owned
descriptor. Rust's runtime keeps no descriptor above standard error before `main`, and neither do glibc and the
loader. The worker also links C and C++ libraries (the engine and, in the Vulkan build, the Vulkan loader), whose
static constructors run before `main`. The argument assumes none of them keeps a descriptor open or starts a
thread there. Closing a C library's descriptor is not undefined behaviour in Rust, but a later `open` could reuse
the number, and the library would then use the wrong file. `libc` is already in Earful's lock file and trusted
by its publisher, so using it adds nothing to audit.

## Options considered

1. **A crate with a safe close by number** (`nix`): keeps `forbid(unsafe_code)`, but adds a critical dependency
   and its audit for one call, and its "safe" close has the same soundness condition, only hidden.
2. **Leave descriptors open**: no `unsafe`, but the engine and a hostile model could use whatever leaked into the
   service (sockets, the keyring's connection).
3. **One `unsafe` call through `libc`, in one function, under `deny(unsafe_code)`**: no new dependency; the one
   exception is in the code, with its reason, and a check keeps it the only one.

## Decision

This record overrides ADR 0005's `forbid(unsafe_code)` rule for the engine worker's package only, because closing
inherited descriptors is a security step that needs one `unsafe` call, and a crate that hides it would cost more
than it protects. Every other rule of ADR 0005 holds for the worker.

- The worker's package MUST use `#![deny(unsafe_code)]`, and MUST hold exactly one `unsafe` block: one
  `close_range` call through `libc`, closing every descriptor above standard error, in one function that carries
  the package's only `unsafe_code` suppression and a safety comment saying why it is sound.
- That call MUST be the worker's first step, before it starts a thread or keeps anything open. Only one check
  MAY come before it: that the worker has a single thread. With a second thread, which only code before `main`
  can have started, or if it cannot tell how many threads it has, the worker MUST refuse to run without making
  the call.
- The worker MUST refuse to run if the call fails, or if anything above standard error is still open after it.
- The library and binary targets of every other Earful package, the service's included, MUST be
  `#![forbid(unsafe_code)]`.
- The worker's one `unsafe` block is in its library and binary targets. Its integration tests and fuzz targets are
  treated like every other package's: this record does not change the rules for them.
- Another `unsafe` block in the worker's library and binary targets MUST NOT be added without a new record.

## Consequences

- No new dependency and no audit for closing descriptors; the `nix` crate is not added.
- The worker's package is the one place in Earful's shipped code with `unsafe`, and the check names it if a second
  one appears.
- The assumption about code before `main` holds only for the libraries the worker links today. A new native
  dependency, or a new release of one, has to be checked against it.
- A future target without glibc's `close_range` wrapper needs the raw system call instead, still in the same one
  block.
- macOS and Windows confinement (ADR 0024) that needs C calls still needs a maintained crate, or a new record.

## Links

- ADR 0002, ADR 0005 (overridden here for the worker's package), ADR 0020, ADR 0023, ADR 0024, ADR 0025.
- `openspec/changes/isolate-speech-engine/` (design 2).
- `close_range(2)`: https://man7.org/linux/man-pages/man2/close_range.2.html
