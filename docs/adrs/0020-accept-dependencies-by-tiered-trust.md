# 0020. Accept dependencies by tiered trust

- Status: Accepted
- Date: 2026-12-16
- Authors: @dafrick
- Scope: `**`
- Change: none
- Supersedes: none
- Overrides: none
- Enforced by: `vet-check`, `deps-check`, review

## Summary

In the context of shipping far more third-party code than we can audit, facing exemptions with no recorded reason
to trust them, we decided to accept each dependency through one of three tiers (outside evidence, our own supplier
assessment, our own audit), each recorded in cargo-vet, with exemptions only as a stopgap that a code owner approves
and that has an end, and not to audit everything nor to trust by default, to achieve a recorded reason for every
crate and review where evidence is weakest, accepting that tiers 1 and 2 trust people and processes, not code we
read.

## Context

ADR 0005 asks for locked, checked and reviewed dependencies and makes `vet-check` require a recorded audit for
each crate. Audits imported from other organisations and trusted publishers cover part of the dependency tree. The
rest is exempt. An exemption says only "not fully checked": it has no approver, no end and no rule for when it is
good enough.

Auditing all of it is not possible: the part that no one else has audited is more code than a small project can
read, and much of it is bundled native libraries and generated bindings. Trusting all of it is what ADR 0005 rules
out.

Supplier management (ISO/IEC 27036) and the open-source guides built on it (the OpenSSF Concise Guide, NIST SSDF
practice PW.4, S2C2F) grade a supplier by evidence and spend review effort by risk. cargo-vet already records three
kinds of evidence: imported audits, `trusted` publisher entries with a start and end date, and our own audits
against named criteria (`safe-to-run`, `safe-to-deploy`). Mozilla, Google (Chromium) and the Bytecode Alliance work
this way: import first, trust a few long-standing publishers, audit the rest; Chromium adds criteria for how risky
the unsafe code is. What we lack is the rule that says which evidence is enough for which crate, and who agrees.

## Options considered

1. **Audit every crate ourselves**: the strongest evidence, but far beyond what a small project can read, and
   it would mostly repeat work larger teams have published.
2. **Keep exemptions with notes (the status quo)**: cheap, and the notes hold real due diligence, but nothing says
   when it is enough, who agreed, or when to look again.
3. **cargo-crev's web of trust**: signed reviews by individuals; few exist for our crates, and trust in a
   reviewer is hard to judge. Useful as one signal, not as the record.
4. **Tiers on cargo-vet (chosen)**: outside evidence first, then our own assessment, then our own audit, each with
   its own record and sign-off; no new tool.

## Decision

Every third-party package that Earful builds, or that the mod or the repo tools run, MUST be accepted through one
of the tiers below before it merges, and again when a trigger below fires. A package takes the lowest-numbered tier
it qualifies for, or MAY be audited (tier 3) instead when that is cheaper, as a small diff from an audited version
often is. The signals, thresholds and commands are in Earful's supply-chain procedure
(`modules/earful/supply-chain/README.md`) and may be tuned there without changing this record.

**Tier 1: trusted on strong outside evidence.** We only confirm the evidence exists.

- An audit from an imported set covers the version at the criteria we need; or
- the version was published by a person or release pipeline that an imported set trusts for that crate, or by a
  project of the Rust organisation; or
- the upstream code is held to a standard well above ours by its makers (for example formal proofs, a FIPS
  validation, continuous fuzzing by a dedicated security team). This covers that upstream code only; the crate's
  own Rust, build script and packaging still need tier 2 or 3.

Recorded as an import, or as a `trusted` entry whose notes name the imported set that trusts the publisher, or the
evidence. Import sources come from cargo-vet's registry or from organisations with a public review process.

**Tier 2: trusted after our own supplier assessment.** We check secondary signals (security policy and contact,
advisory history and how it was handled, maintainers and their history, release practice, OpenSSF Scorecard,
adoption) and review the crate's risk surface: build scripts, proc macros, native code, unsafe code, and any
network, file, process or environment access. A crate MUST NOT be accepted at tier 2 if it parses untrusted input
that reaches Earful from outside the machine, or if the risk review finds something it cannot explain; it goes to
tier 3. A binding that only passes such input on to a native library, and does not parse it itself, MAY be tier 2;
the library is assessed as its own upstream.

Recorded as a `trusted` entry for that publisher and crate, with a shorter end than tier 1 and notes that say it is
tier 2, list the signals seen and say the trust is our own decision.

**Tier 3: audited by us.** We read the exact version, or the diff from an audited version, against the criteria
it needs: `safe-to-deploy` for what ships or runs at build time, `safe-to-run` for what only tests use. Recorded
as an audit in cargo-vet. For a crate that bundles a native library, the audit covers the Rust, the build script
and that the bundled sources match the named upstream release; the upstream library is assessed as its own
supplier at tier 1 or 2, and the audit notes say which.

**Exemptions.** An exemption is not a tier. One MAY be added only to unblock work, and its notes MUST name who
approved it and when it ends: a date for a crate that a release target builds, or an event (for example "until
Earful ships on Windows") for a crate no release target builds. Exemptions for crates a release target builds
SHOULD be cleared before the first release that is not a pre-release.

**Who signs off.**

- Tier 1: anyone, person or agent, may record it; review checks the evidence. A new import source needs a code
  owner.
- Tier 2: anyone may prepare the assessment; a code owner approves it.
- Tier 3: anyone may audit. An AI agent MAY write an audit, but it counts only once a person has reviewed and
  approved it. Until then the record MUST mark it as pending human review, and releases and checks MUST treat the
  crate as not yet audited. A rejected audit is replaced by an exemption or a new audit. Critical crates (ADR 0005)
  and crates with native code MUST have a person's review before a release ships them.
- Exemptions: a code owner only.

**When to re-assess.**

- A new dependency or a new version: `vet-check` fails until it is covered. A tier 2 publisher's new version stays
  trusted, so review MUST look at what the update adds to the risk surface.
- A change of publisher or owner on crates.io: earlier trust does not carry over; assess again from tier 1.
- An advisory (RustSec, GitHub) against a crate we use, or a security incident at its publisher: re-assess its
  tier. `deps-check` already blocks known vulnerable versions.
- A `trusted` entry or an exemption reaching its end, or a crate starting to build for a release target.

**Other ecosystems.** Where no tool like cargo-vet exists (npm, for example), a package is assessed with the same
tiers and the result is written in the pull request that adds it. Models, Nix inputs and GitHub Actions are not
covered here (ADR 0005, ADR 0019).

## Consequences

- Every crate has a recorded reason to trust it, a person who agreed, and an end or date to look again.
- Our review time goes where outside evidence is weakest: crates with little outside evidence, crates that parse
  outside input, and the Rust around bundled native libraries.
- Tiers 1 and 2 trust people and processes, not code we read; a compromised trusted publisher gets through until
  an advisory or an update review catches it. Short trust periods and the publisher-change trigger limit that.
- Bundled native libraries are accepted on their makers' evidence, and the record says so.
- cargo-vet accepts an audit whether or not a person has approved it, so until a check can tell a pending audit
  from an approved one, review does not accept a crate on a pending audit alone.
- Work follows: moving existing exemptions and pending audits into tiers, and teaching `vet-check` to refuse an
  exemption without an approver and an end, a tier 2 entry whose notes do not say so, and a release that relies on
  a pending audit.

## Links

- ADR 0005 (security first), ADR 0017 (platforms), ADR 0019 (one environment).
- cargo-vet: https://mozilla.github.io/cargo-vet/ (criteria, importing audits, trusting publishers).
- OpenSSF Concise Guide for Evaluating Open Source Software:
  https://best.openssf.org/Concise-Guide-for-Evaluating-Open-Source-Software
- OpenSSF Scorecard: https://scorecard.dev
- S2C2F: https://github.com/ossf/s2c2f
- NIST SP 800-218 (SSDF), practice PW.4: https://csrc.nist.gov/pubs/sp/800/218/final
- ISO/IEC 27036, information security for supplier relationships (the conceptual parent).
- Chromium's crate audits and `ub-risk` criteria:
  https://google.github.io/comprehensive-rust/chromium/adding-third-party-crates/reviews-and-audits.html
- Earful's procedure: `modules/earful/supply-chain/README.md`.
