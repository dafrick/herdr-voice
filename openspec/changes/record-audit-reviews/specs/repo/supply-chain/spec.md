## ADDED Requirements

### Requirement: An AI agent's audit is marked until a person approves it
A cargo-vet audit SHALL count as approved only when `who` is `@<handle> <email>` with the handle of a code owner.
Every other audit SHALL start its notes with the pending marker, and an approved audit SHALL NOT. The check SHALL report how many audits are
still pending without failing on them.

#### Scenario: Unapproved audit without the marker
- **WHEN** an audit's `who` is an AI agent, or anyone but a code owner in the `@<handle> <email>` form, and its notes do not start with "AI-agent audit (not a human attestation;
  human review pending)."
- **THEN** `vet-check` fails and names the audit's line

#### Scenario: Approved audit still marked pending
- **WHEN** an audit's `who` names a code owner as `@<handle> <email>` and its notes still start with the pending marker
- **THEN** `vet-check` fails and names the audit's line

#### Scenario: Pending audits
- **WHEN** some audits are pending and every marker matches its `who`
- **THEN** `vet-check` passes and prints how many audits await a person's review
