# 0010. Define the protocol schema-first and version it with checked semver

- Status: Accepted
- Date: 2026-12-15
- Authors: @dafrick
- Scope: `modules/earful/**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `schema-check`, `client-check`, `compat-check`, review

## Summary

In the context of several clients, released on their own schedules, talking to one service, facing clients that
break whenever the service changes, we decided to generate the protocol schema and client libraries from the Rust
types and to give the protocol its own semantic version, checked against the last released schema, and not
hand-written clients nor a version people bump by feel, to achieve clients that know exactly which services they
work with, accepting leftover fields until the next major version.

## Context

The mod pins one Earful version, but a person may also have an older or newer Earful from Nix or Homebrew, and
later clients may update on their own schedule. Clients in Rust and TypeScript must agree with the service on every name and type. Later
changes (pause, cleanup, history, stats, queueing, updates) all add to the protocol.

Semantic versioning says what a version number promises: the major version changes on a breaking change, the
minor on an addition, the patch on anything else. Its weakness is that people bump it by feel. Because the schema
is generated, a program can compare two releases and tell which bump a change needs.

A service can also keep speaking the previous major version for a while, so clients released elsewhere have time
to move. Every client today ships from this repo, so a breaking change can instead ship as one release of Earful and
the mod together, and a mismatch is fixed by upgrading, not by negotiating.

## Options considered

1. **Earful's own version decides compatibility**: coarse; Earful changes for many reasons besides the protocol.
2. **Hand-written clients per language**: drift is found by users, not by CI.
3. **An integer generation, append-only within it**: simple, but a generation is a major version under another
   name, with no way to say which additions a client needs.
4. **A semantic version for the protocol, checked against the schema**: a standard everyone reads the same way;
   the check makes it trustworthy.

## Decision

- The protocol types MUST live in `earful-proto`. An OpenRPC/JSON Schema file and the TypeScript client MUST be
  generated from them and checked into the repo; CI fails when they are out of date.
- The protocol MUST have its own semantic version, `MAJOR.MINOR.PATCH`, starting at `1.0.0`, separate from the
  Earful version and recorded in the schema.
  - **Major**: anything removed, renamed, given a new type or a new meaning (a method, field, event, outcome code
    or note), or a new required request field.
  - **Minor**: anything added that old clients can ignore.
  - **Patch**: changes to descriptions only, with the same shapes.
- `compat-check` MUST compare the schema with the last released one and fail when the version bump is smaller than
  the change needs.
- `hello` MUST return the protocol version and the feature list. A client works with any service of the same major
  version and at least the minor version it needs. Clients MUST ignore fields and events they do not know.
- The service MUST speak only its own major version. `hello` MUST fail with a distinct error for each direction
  (client too new, client too old), naming the service's protocol and the one the client asked for.
- A breaking change MUST ship as one release: Earful with the new major version and a mod release that pins it
  (ADR 0016). On a mismatch, clients upgrade rather than negotiate (`add-earful-updates`).
- Shapes that later changes will need SHOULD be designed in from the start where cheap (for example, sessions are a
  list from `1.0.0`, ADR 0015).

## Consequences

- A client knows from one number whether a service fits, and the number can be trusted because CI checks it.
- Additions are minor bumps, so they are cheap; mistakes in names stay until the next major version, so reviews of
  protocol changes must be careful.
- Only one major version is ever spoken, so there is no code for old versions. A breaking change forces every
  client to upgrade at once, which is cheap while all clients ship from this repo; a client released elsewhere
  would need a new decision before the next major bump.
- Every protocol change touches the schema, the TS client and possibly the version in the same pull request.

## Links

- Semantic Versioning 2.0.0: https://semver.org
- ADR 0009, ADR 0015, ADR 0016, `openspec/changes/add-repo-foundation/`.
