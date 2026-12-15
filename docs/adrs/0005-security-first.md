# 0005. Build security in from the start

- Status: Accepted
- Date: 2026-12-14
- Authors: @dafrick
- Scope: `**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `deps-check`, `vet-check`, `lock-check`, `secrets-check`, `actions-check`, `lint-check`, review

## Summary

In the context of a tool that hears what people say at work and runs on their machines, facing attackers who use
AI to find and exploit weaknesses faster and more cheaply every year, we decided to make security a requirement of
every change: standard tools and libraries only, encryption by default for what we store, locked and reviewed
dependencies, and automated checks for secrets, vulnerabilities and unsafe code, and not to add security later
nor build our own, to achieve a tool that stays safe as attacks get cheaper, accepting more checks and slower
adoption of new dependencies.

## Context

Dictated text holds code, names, plans and sometimes secrets. Earful runs as the person, installs binaries and
models, and later talks to remote cleanup providers. AI tools now find bugs in code and dependencies at scale, and
supply-chain attacks (a hijacked package, a poisoned release, a leaked token in a workflow) are common. Fixing
security after release is slow and leaves people exposed. We have little security staff time, so the protection
must come from defaults, standard tools and automated checks (ADR 0002).

On encryption: data we store only for the person is protected by symmetric encryption, which is not threatened by
quantum computers at 256-bit key sizes. Public-key methods (RSA, elliptic curves) are needed where we talk to or
verify others, and for history, which Earful must be able to write while it is locked. They are not known to be
broken today, but a future quantum computer would break them, so recorded traffic could be decrypted later.
Signatures do not have that problem: they matter only when checked.

## Options considered

1. **Add security when the product matures**: faster start, but weaknesses become habits and dependencies pile up.
2. **Custom security code tuned to our needs**: full control, but the most common source of serious bugs.
3. **Secure defaults, standard tools, automated checks from day one**: some upfront work; most protection comes
   for free from well-reviewed tools.

## Decision

**No homegrown security.** Anything security-related MUST use well-known, maintained libraries and tools. We MUST
NOT write our own cryptography, password handling or security protocols.

**Encrypted by default.** Everything Earful keeps on disk beyond a session (history, stats) and every credential
(API keys) MUST be encrypted at rest. The runtime folder, which is held in memory and cleared at logout, is the
only place text MAY be kept unencrypted (the last result), readable only by the person.

- History and stats MUST be stored in the `age` format, encrypted to a post-quantum hybrid public key, so writing
  never needs a secret; only reading needs the private key (`add-dictation-history` design 4).
- The private key MUST be stored only in the operating system's keyring (the default) or in a file encrypted with a
  passphrase the person sets. A passphrase MUST NOT be stored.
- Credentials such as API keys MUST be kept in the keyring.
- In transit: TLS 1.3 only, through `rustls`, with hybrid post-quantum key exchange (X25519 + ML-KEM) where the
  other side supports it. RSA key exchange and plain HTTP MUST NOT be used. The one exception is the loopback
  WebSocket between clients and Earful on the same machine, which ADR 0009 protects without TLS.
- Releases MUST ship SHA-256 checksums and signed build attestations (Sigstore). We SHOULD move to post-quantum
  signatures when standard tools support them.
- Encryption at rest protects backups, synced folders, lost disks and other users of the machine. It does not stop
  malware running as the person; least privilege and short retention limit what that can see.

**Least privilege, small attack surface.** Earful MUST NOT listen on any address but loopback, and every
connection MUST prove it holds the token of the running service (ADR 0009). Its runtime folder and files MUST be
readable only by the person. Nothing MAY run as root. Commands MUST
be run with argument lists, never through a shell string. Every input from the WebSocket, CLI and files MUST have size
limits and be validated; the protocol parser SHOULD be fuzzed. Rust code outside the model and audio bindings MUST
use `#![forbid(unsafe_code)]`.

**No secrets in the repo or logs.** `secrets-check` runs before each commit and in CI; GitHub secret
scanning with push protection is on. Logs MUST NOT contain transcripts, audio or keys.

**Locked, checked and reviewed dependencies.**

- Lock files (`Cargo.lock`, `pnpm-lock.yaml`, `flake.lock`) MUST be committed, and every build MUST use them
  unchanged.
- `deps-check` checks every dependency for known vulnerabilities, licences, banned crates and allowed sources; it
  fails on known vulnerabilities.
- Dependencies SHOULD be added deliberately, preferring few, well-maintained ones. Critical dependencies
  (cryptography, networking, parsing, audio, model bindings) MUST get due diligence before they are added;
  `vet-check` makes sure each has a recorded audit, reusing audits others have published.
- Updates come through an update bot with a waiting period before adopting a new release, except for security
  fixes. Package install scripts MUST be off.
- GitHub Actions MUST be pinned to commit hashes, and workflow tokens MUST be read-only by default; `actions-check`
  checks the workflows.

**Process.** Every change MUST get a security review before it merges; we do not prescribe how. `SECURITY.md`
explains how to report a problem privately. The repo MUST require review (including code owners, ADR 0003) and
passing checks before merge, and runs code scanning and a supply-chain security score.

## Consequences

- Most security rules are enforced by checks, so agents and people get the same feedback before review.
- Writing history never needs a secret; reading it needs the keyring or an unlock. The history change designs
  that flow.
- New dependencies take longer to add; that is intended.
- CI runs more tools; they must stay fast enough for every pull request.
- Privacy promises (ADR 0013) rest on these protections.

## Links

- OpenSSF Scorecard: https://scorecard.dev
- RustSec and cargo-deny: https://rustsec.org, https://github.com/EmbarkStudios/cargo-deny
- cargo-vet: https://mozilla.github.io/cargo-vet/
- ADR 0002, ADR 0009, ADR 0013, ADR 0016, `openspec/changes/add-dictation-history/`.
