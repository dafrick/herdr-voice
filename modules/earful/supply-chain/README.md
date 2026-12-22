# Accepting a crate

How to put a crate into one of the tiers of [ADR 0020](../../../docs/adrs/0020-accept-dependencies-by-tiered-trust.md).
The files here are cargo-vet's: `config.toml` (imports, policy, exemptions), `audits.toml` (our audits and
`trusted` entries) and `imports.lock` (what we use from imported sets). Run the commands in `modules/earful`,
inside `nix develop`.

The fuzz targets (`../fuzz`) have their own store in `fuzz/supply-chain/`, since cargo-vet keeps one per workspace.
Its records for crates this store covers are copies of the entries here: when you change, approve or end one here,
copy it there too (`vet-check` fails while they differ).

## 1. See what is missing

`cargo vet` fetches the imports and fails on any crate without cover. `cargo vet suggest` lists the cheapest way to
cover each one and prints a `NOTE:` when an imported set trusts its publisher. Do the steps below for each.

## 2. Tier 1: outside evidence

- **Imported audit.** If `cargo vet` passes after the update, you are done.
- **Imported trust.** cargo-vet (0.10.4, checked on 2026-12-16) does not apply `trusted` entries from imported sets; it
  only mentions them in `suggest`. Add our own with `cargo vet trust <crate> <publisher> --criteria safe-to-deploy
  --notes '…'`; the end date defaults to one year, cargo-vet's maximum. Notes: `Tier 1: <set> trusts <publisher> for
  <crate>.` A release pipeline is a publisher too (`github:<owner>/<repo>`, crates.io trusted publishing).
- **Rust organisation.** A crate owned on crates.io by `rust-lang-owner` or a `rust-lang` team, or released from
  a `github:rust-lang/*` pipeline: as above, notes `Tier 1: Rust project (<repo>).`
- **Hardened upstream.** Only for the bundled upstream library of a `-sys` crate; name the evidence (proofs,
  FIPS certificate, OSS-Fuzz project) in the notes of that crate's tier 2 or 3 record.

A new import source: add it under `[imports]` in `config.toml` (registry:
<https://raw.githubusercontent.com/mozilla/cargo-vet/main/registry.toml>); a code owner approves.

## 3. Tier 2: our supplier assessment

Not allowed for a crate that parses data from outside the machine (for example HTTP responses, TLS handshakes it parses
itself, downloaded files); go to tier 3. A binding that only hands such data to a native library without parsing it may
stay here (see [Decisions and snapshots](#decisions-and-snapshots) for aws-lc-rs).

Collect the signals; a crate passes when none is a red flag and most are green:

| Signal                  | Green                                                         | Red flag                                          |
| ----------------------- | ------------------------------------------------------------- | ------------------------------------------------- |
| Maintainers             | 2 or more, or an organisation; or one with 3+ years on it     | new owner in the last 6 months, owner unknown     |
| Releases                | trusted publishing or the same long-standing publisher        | publisher changed without notice                  |
| Activity                | a release or commit in the last 12 months, or "finished" code | open soundness issues with no answer              |
| Security contact        | `SECURITY.md`, GitHub private reporting or a security email   | none, and advisories were handled in public       |
| Advisories              | none, or fixed quickly (RustSec, GitHub)                      | unfixed, or fixed only after months               |
| Scorecard (aggregate)   | 5 or more                                                     | below 3, or `Maintained` 0                        |
| Adoption                | widely used (reverse dependencies, downloads)                 | few users and a name close to a popular crate     |

Then review the risk surface of the exact version (`cargo vet inspect <crate> <version>`):

- `build.rs` and proc macros: what they read, write, run or download;
- native code and FFI: what is compiled or linked, and whether it is vendored or found on the system;
- `unsafe`: count it (`rg -c '\bunsafe\b' src`), read the sites in the code paths Earful uses;
- network, file, process and environment access, and which of it Earful reaches.

Record: `cargo vet trust <crate> <publisher> --end-date <date>`, at most 6 months away, notes starting `Tier 2: our own
decision.` (the prefix says the entry is tier 2), then the signals (with the Scorecard score and date) and what the risk
review covered and did not. A code owner approves the pull request.

Scorecard: <https://scorecard.dev/viewer/?uri=github.com/OWNER/REPO>, or the API at
`https://api.securityscorecards.dev/projects/github.com/OWNER/REPO`. Publisher and trusted publishing: the
version's page on crates.io, or `https://crates.io/api/v1/crates/<crate>/<version>` (`published_by`,
`trustpub_data`).

## 4. Tier 3: our audit

Prefer a delta: `cargo vet suggest` shows `cargo vet diff <crate> <from> <to>` when an audited version exists.
Otherwise `cargo vet inspect`. Certify with `cargo vet certify <crate> <version>` (or `<from> <to>`) at
`safe-to-deploy`, or `safe-to-run` for a test-only crate.

An AI agent may write an audit, but it counts only once a person (not an agent) has reviewed and approved it:

- Until then its notes start with `AI-agent audit (not a human attestation; human review pending).`
- On approval, `who` becomes the code owner who approved it, as `@<handle> <email>` with their GitHub noreply
  address (`@dafrick <8029749+dafrick@users.noreply.github.com>`), and the pending note is removed: the notes start
  with `AI-agent audit.`
- A rejected audit is deleted; the crate goes back to an exemption with an end (section 5), or gets a new audit.

A pending audit counts as no audit yet. cargo-vet accepts it, and so does `vet-check`: an audit counts as approved
only when `who` is `@<handle> <email>` with a handle in `.github/CODEOWNERS`. `vet-check` fails when any other `who`
lacks the marker, or an approved one keeps it, and prints how many audits are pending. Until a check refuses them, review applies the rule: a pull request does not accept a new crate or version
on a pending audit alone, and a release that is not a pre-release does not ship a critical crate (ADR 0005) whose
only audit is pending. Find them with `rg -n 'human review pending' audits.toml`.

For a `-sys` crate: audit the Rust, `build.rs` and packaging, and check that the bundled sources match the upstream
tag it names (diff against a fresh checkout). The upstream library gets its own tier 1 or 2 note.

## 5. Exemptions

Only to unblock work, and a code owner adds or approves it. The notes end with
`Approved by @<handle> on <date>; ends <date>.` (at most 90 days away) for a crate a release target builds, or
`Approved by @<handle> on <date>; until <event>.` for one no release target builds. Check what a target builds
with `cargo tree -p earful -e normal,build --target <triple>`.

Until the code owner has approved it, write `Approval pending (@<handle>);` in place of `Approved by @<handle> on
<date>;`, keeping the end. `vet-check` accepts that only up to `PENDING_UNTIL` in `scripts/check/vet.ts`; the code
owner moves that date or approves each exemption by putting in the approval line.

## Reviews and decisions

A crate family (the crates behind one job, such as downloads or the microphone) has a review file in
[`reviews/`](reviews/): the full, dated report (governance, code review, risk, recommendation, remediation), a
re-review date, and at the end a **Decision**: status (approved, rejected or pending), by whom, the date, any
conditions and the owner's comments. Copy the shape of an existing file.

- **Records stay short.** An audit of a family's crate has notes of one line plus `Review: reviews/<family>.md.`
  A family's tier 1 or tier 2 `trusted` entry ends its notes with `Governance: reviews/<family>.md#<governance
  heading>; re-review by <date>.`
- **Re-review date.** Governance is checked again by then, even when no version changes: add a dated section to the
  file and move the date.
- **Decisions live in git.** The owner may decide on a review page, but it is only an inbox: a pull request applies
  each decision to the Decision block and the records (`who`, the pending marker, conditions in the notes).
- **Small audits** of a crate outside any family keep their notes inline in `audits.toml`: the notes are the whole
  report, and `who` with the pull request that set it is the decision. A condition goes in the notes; a crate whose
  report or the owner's comments do not fit in a paragraph gets a review file.
- **Withheld findings.** The repo is public. A finding that is not yet fixed or reported upstream is summarised
  without its details; the details stay with the reviewer until the owner has had it reported.

## When to come back

`cargo vet` tells you about new crates and versions. Also re-assess when RustSec or GitHub publishes an advisory
for a crate we use, when its crates.io owners change, and when a `trusted` end date or an exemption end is within
a month (`rg -n '^end = ' audits.toml`).

## Decisions and snapshots

Dated; each holds as of its date and is not updated in place.

- 2026-12-20, correction to the entry below (harden-dependency-use 7.1): the evidence for AWS-LC as a tier 1
  upstream is proofs of parts of it, AWS's own fuzzing CI (not OSS-Fuzz), and FIPS 140-3 validation of its
  AWS-LC-FIPS branches, not of the aws-lc-sys build Earful uses.
- 2026-12-19, decided by @dafrick: aws-lc-rs is tier 2. It passes TLS data to AWS-LC without parsing it itself;
  AWS-LC is a tier 1 upstream (proofs, FIPS validation, fuzzing).
- 2026-12-16, snapshot at Earful 0.1.0-rc.2: about 250 crates; 64 exempt, eight of them critical (cpal, alsa,
  alsa-sys, whisper-rs, whisper-rs-sys, aws-lc-rs, aws-lc-sys, ureq). Auditing all exempt crates would mean reading
  about 5.5 million lines, most of them C and generated bindings (AWS-LC, whisper.cpp, the Windows and Android
  bindings).
- 2026-12-20, snapshot after the owner's review of the exemptions: 18 crates trusted at tier 1 and 13 at tier 2.
  Tier 1 now also holds 10 windows-rs crates, within Firefox's publication window for kennykerr, and js-sys,
  wasm-bindgen and wasm-bindgen-macro-support, within the window Mozilla's cargo-vet project trusts their pipeline for. 15 exemptions became
  audits the owner approved. 18 crates (19 entries) stay exempt: whisper-rs, whose approval is pending while Earful
  moves to transcribe-cpp, and 17 crates no release target builds.
- 2026-12-19, decided by @dafrick: the 55 pending AI-agent audits approved. Only dasp_sample 0.11.0 stays
  pending; it lacked the pending marker until then. Deep-audit reports for seven families are in `reviews/`, each
  pending the owner's review.
- 2026-12-22, decided by @dafrick: dasp_sample 0.11.0's AI-agent audit approved; no Earful audit is pending now.
