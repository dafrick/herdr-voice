# Spec Delta

## Purpose

Defines how herdr-voice and Earful are built, checked and released from one repo, so the two pieces stay
compatible and every release is verifiable.

## ADDED Requirements

### Requirement: One-command development environment
The repo SHALL provide a Nix dev shell with every tool needed to build, test and release both pieces, and SHALL
document an equivalent setup without Nix.

#### Scenario: Fresh clone with Nix
- **GIVEN** a machine with Nix and flakes enabled
- **WHEN** a contributor runs `nix develop` and then `just check` in a fresh clone
- **THEN** all checks run without installing anything else

#### Scenario: Without Nix
- **GIVEN** a machine without Nix
- **WHEN** a contributor follows the documented manual setup
- **THEN** `just check` runs with the same results

### Requirement: Same environment locally and in CI
Every CI job SHALL run a `just` recipe inside the Nix dev shell, with no tool installs or test logic of its own.
Contributors SHALL be able to use the same environment in a dev container or on the host, and on the host,
programs started by recipes SHALL keep their runtime files inside the working tree.

#### Scenario: Reproduce a CI failure
- **GIVEN** a CI job failed in `just journey-run`
- **WHEN** a contributor runs `just journey-run` in the dev container in a clean clone at that commit
- **THEN** it fails the same way

#### Scenario: Workflow with its own step
- **GIVEN** a workflow step that runs `cargo test` directly
- **WHEN** `just check` runs
- **THEN** `actions-check` fails and names the step

#### Scenario: Dev container
- **GIVEN** a machine with Docker and no Nix
- **WHEN** a contributor opens the repo in its dev container and runs `just check`
- **THEN** the checks run in the same dev shell CI uses

#### Scenario: Host stays tidy
- **GIVEN** a contributor on the host in `nix develop`
- **WHEN** they run `just earful-run` and dictate
- **THEN** Earful's config, models and runtime files are under `.dev/` in the working tree, and `just dev-clean`
  removes them

### Requirement: Executable user journeys
The repo SHALL provide a journey runner: Playwright tests with described steps that drive the mod in a headless,
pinned herdr-app against Earful's test mode, and a reporter that writes a clickable storyboard, a GIF per path and
an index to the module's `docs/journeys/`. A check SHALL fail when that output is out of date.

#### Scenario: Storyboard from a journey
- **GIVEN** a journey with two tests that share their first three steps and differ at a check
- **WHEN** a contributor runs `just journey-run`
- **THEN** the storyboard shows the three steps once, then the check with both branches, and each path has a GIF

#### Scenario: UI no longer matches
- **GIVEN** a journey asserts the control shows "Copied to clipboard"
- **WHEN** the mod's message changes
- **THEN** the journey fails at that step

#### Scenario: Stale storyboard
- **GIVEN** a journey changed but its storyboard was not regenerated
- **WHEN** `just check` runs
- **THEN** `journey-check` fails and names the journey

### Requirement: Real-model tests
The repo SHALL provide `just model-test`, which runs Earful with real models against recorded speech and its
failure modes. CI SHALL run it nightly, on pull requests that touch Earful's audio, transcription, model or session
code, and on demand, and SHALL NOT include it in `just check`.

#### Scenario: Nightly failure
- **GIVEN** the nightly model tests fail on `main`
- **THEN** an issue is opened or updated with the failing test

#### Scenario: Unrelated change
- **GIVEN** a pull request that only changes the mod
- **THEN** the model tests do not run for it

### Requirement: Single check entry point
The repo SHALL provide one command that runs every check CI runs: formatting, lints, tests, schema drift, TS client
drift, the herdr-app mod check, OpenSpec validation, the dependency policy and the security checks. It SHALL name
the failing step.

#### Scenario: Lint failure
- **GIVEN** a clippy warning in `earful`
- **WHEN** a contributor runs `just check`
- **THEN** the command fails and says the clippy step failed

### Requirement: CI gates every pull request
CI SHALL run the single check entry point on every pull request and on the main branch, and a pull request SHALL
NOT be mergeable while it fails.

#### Scenario: Red check
- **GIVEN** a pull request whose tests fail
- **THEN** the pull request shows a failed required check and cannot be merged

### Requirement: Protocol drift is caught
The checked-in protocol schema and the generated TS client SHALL match what the protocol crate generates. A
mismatch SHALL fail the checks and the regeneration command SHALL fix it.

#### Scenario: Changed type, stale schema
- **GIVEN** a contributor added a field to a protocol type without regenerating
- **WHEN** checks run
- **THEN** the schema drift step fails and tells them to run `just schema-gen`

### Requirement: Protocol version matches the change
The checks SHALL fail when the protocol version bump is smaller than the change to the last released schema needs:
a major bump for anything removed, renamed or changed in type, a minor bump for anything added.

#### Scenario: Removed field
- **GIVEN** the last release's schema has `State.target_label`
- **WHEN** a change removes it and the protocol version stays at 1.x
- **THEN** the compatibility step fails

### Requirement: Dependency policy
The checks SHALL reject dependencies with known security advisories or with licences outside an allow-list
compatible with Apache-2.0 distribution.

#### Scenario: GPL dependency
- **WHEN** a change adds a dependency under GPL-3.0
- **THEN** the dependency policy step fails and names it

#### Scenario: Known vulnerability
- **WHEN** a dependency in a lock file has a published security advisory
- **THEN** `deps-check` fails and names the dependency and advisory

#### Scenario: Unreviewed critical crate
- **WHEN** a change adds a crate that has no recorded `cargo vet` audit or exemption
- **THEN** `vet-check` fails and names it

### Requirement: Earful releases are complete and verifiable
Tagging an Earful version SHALL build every release target, publish them together with a SHA-256 file and the
schema, or publish nothing if any target fails. Release binaries SHALL report the tagged version and protocol.

#### Scenario: One target fails
- **GIVEN** the aarch64 build fails during a release
- **THEN** no GitHub release is published for that tag

#### Scenario: Version check
- **WHEN** a released binary runs `earful version --json`
- **THEN** it prints the tagged version and the protocol version

### Requirement: Mod releases pin a published Earful
The mod's lock file SHALL name an Earful release that exists, with the published checksums, and the checks SHALL
fail otherwise. Releasing the mod SHALL produce the mod folder in the layout herdr.dev/mods expects.

#### Scenario: Lock points at a missing release
- **GIVEN** `earful.lock.json` names a version with no published release
- **WHEN** checks run
- **THEN** the lock-file step fails

### Requirement: No secrets or personal data in the repo
The checks SHALL scan for committed secrets, and tests and fixtures SHALL use synthetic audio and text, or
recordings whose recording is in the public domain or under CC0 with their source and licence recorded, and never
anyone's private voice.

#### Scenario: Committed token
- **WHEN** a change adds a file containing an API token
- **THEN** the secret scan fails

### Requirement: Architecture decision records
The repository SHALL keep architecture decisions as numbered ADRs in `docs/adrs/`, one decision each, following
`docs/adrs/template.md` as set out in ADR 0000, with no hand-kept index. Accepted ADRs SHALL NOT be rewritten; a
changed decision SHALL get a new ADR that supersedes the old one. `just adr-check` SHALL fail on a malformed record
and on any Proposed record.

#### Scenario: New ADR from the template
- **WHEN** a contributor runs `just adr-new "Add a Unix socket transport"`
- **THEN** a file with the next number is created from the template with status Proposed and today's date

#### Scenario: Records for a path
- **WHEN** an agent runs `just adr-list modules/earful/crates/earful/src/sink.rs`
- **THEN** only the records whose scope covers that path are listed, each with number, status and title

#### Scenario: Verbose listing
- **WHEN** an agent runs `just adr-list --verbose`
- **THEN** each record is shown with its date, scope, change and summary as well

#### Scenario: Missing summary
- **GIVEN** an ADR without the Summary section
- **WHEN** `just check` runs
- **THEN** it fails and names the ADR

#### Scenario: Proposed record blocks the merge
- **GIVEN** a pull request that adds an ADR with status Proposed
- **WHEN** CI runs `just check`
- **THEN** it fails until the status is Accepted or Rejected

#### Scenario: Superseding a decision
- **GIVEN** ADR 0009 is Accepted
- **WHEN** the decision changes
- **THEN** a new ADR lists 0009 under Supersedes, and 0009 only gains "Superseded by" in its status line

#### Scenario: Override without a broader record
- **GIVEN** an ADR scoped to `modules/earful/**` that lists under Overrides a record scoped to `modules/herdr-voice/**`
- **WHEN** `just check` runs
- **THEN** it fails and names both records

### Requirement: Proposed records can be reviewed in place
The git hooks SHALL check ADRs with `just adr-check --allow-proposed`, which reports a Proposed record without
failing, so the record can be committed and pushed to its pull request in `docs/adrs/`. `just check` and CI SHALL
still fail on it.

#### Scenario: Proposed record under review
- **GIVEN** a branch that adds an ADR with status Proposed and no other problem
- **WHEN** the contributor commits and pushes it with the hooks installed
- **THEN** the hooks pass and name the Proposed record, and CI's checks fail on it

### Requirement: ADR check cases
`just adr-check` SHALL fail when a section or fact line is missing or out of order, the file name does not match
the number, the summary is not one sentence or exceeds 100 words, the status is invalid or Proposed, Supersedes
and Superseded by do not match, Authors holds anything but GitHub handles, Enforced by names no existing check, a
scope matches no file, or a link is broken.

#### Scenario: Agent as author
- **GIVEN** an ADR whose Authors line names an agent instead of a GitHub handle
- **WHEN** `just check` runs
- **THEN** it fails and names the ADR and the Authors line

#### Scenario: Long summary
- **GIVEN** an ADR whose summary has 130 words
- **WHEN** `just check` runs
- **THEN** it fails and names the ADR

### Requirement: ADR rule words and precedence
Rules in an ADR's Decision SHALL use the RFC 2119 keywords. All ADRs whose scope covers a file SHALL apply at once;
a narrower ADR SHALL override a broader one only by listing it under Overrides and saying why.

#### Scenario: Conflicting records without an override
- **GIVEN** an ADR scoped to `modules/earful/**` that contradicts an ADR scoped to `**` and lists nothing under Overrides
- **WHEN** the change is reviewed
- **THEN** one of the records must be changed before merge

### Requirement: Static checks for written rules
A mechanical rule SHALL be enforced by the strongest deterministic check that can express it (type system, then
linter or formatter, then script or test), added in the change that introduces the rule, as set out in ADR 0002.
Checks SHALL block rather than warn, SHALL run in CI with the same command as locally, and SHALL name the file and
rule on failure. Exceptions SHALL be inline suppressions with a reason. Judgment calls SHALL be left to review.

#### Scenario: Check names the rule
- **GIVEN** a change that breaks a checked rule
- **WHEN** `just check` runs
- **THEN** it fails with the file and the name of the rule

#### Scenario: Suppression without a reason
- **GIVEN** a change that adds `#[allow(clippy::unwrap_used)]` with no reason
- **WHEN** `just check` runs
- **THEN** `suppress-check` fails and names the line

#### Scenario: Fast check before commit
- **GIVEN** a staged file that is not formatted
- **WHEN** the contributor commits
- **THEN** the pre-commit hook fails with `fmt-check`

### Requirement: Modules
Every folder directly in `modules/` SHALL be a module, and no other folder SHALL be one (ADR 0003). A module SHALL
use another only through its published interface. `just check` SHALL fail when a module's code or build files
reach into another module's folder.

#### Scenario: New module
- **WHEN** a contributor adds `modules/example/` with its documents
- **THEN** `just check`, `just adr-list` and the code owner generator treat it as a module with no other change

#### Scenario: Reaching into another module
- **GIVEN** `modules/herdr-voice/` imports a file from `modules/earful/crates/`
- **WHEN** `just check` runs
- **THEN** it fails with `module-check` and names the import

### Requirement: Repo and module documents
The repository root and each module SHALL have `README.md` (use), `CONTRIBUTING.md` (development), `AGENTS.md`
(pointing to both and to the ADRs and OpenSpec) and `CLAUDE.md` containing only `@AGENTS.md`, and each module
SHALL have a `CODEOWNERS`, as set out in ADR 0003. `just check` SHALL fail when one is missing, when `CLAUDE.md`
holds anything else, when `.github/CODEOWNERS` differs from what `just codeowners-gen` writes, or when a link in
them is broken.

#### Scenario: Code owners out of date
- **GIVEN** a line is added to `modules/earful/CODEOWNERS` and `just codeowners-gen` is not run
- **WHEN** `just check` runs
- **THEN** it fails with `docs-check` and says to run `just codeowners-gen`

#### Scenario: Module without AGENTS.md
- **GIVEN** `modules/earful/AGENTS.md` is deleted
- **WHEN** `just check` runs
- **THEN** it fails and names the missing file

#### Scenario: Agent starting in a module
- **WHEN** an agent opens `modules/herdr-voice/` and reads `AGENTS.md`
- **THEN** it is pointed to that module's README and CONTRIBUTING, the root documents, `docs/adrs/` with
  `just adr-list <path>`, and `openspec/`

### Requirement: Discoverable commands
Every repo task SHALL be a `just` recipe with a group and a one-line description, named noun-then-verb as set out
in ADR 0004. Running `just` or `just help` SHALL list every recipe with its description. No recipe SHALL prompt
for input.

#### Scenario: Agent lists the commands
- **WHEN** an agent runs `just help` in a fresh clone
- **THEN** every recipe is listed by group with its description, including every `*-check` recipe

#### Scenario: Undocumented recipe
- **GIVEN** a recipe without a doc comment
- **WHEN** `just check` runs
- **THEN** `just-check` fails and names the recipe

### Requirement: Hardened CI and supply chain
Builds SHALL use the committed lock files unchanged. Workflows SHALL pin every action to a commit hash and use a
read-only token unless a job needs more, as set out in ADR 0005.

#### Scenario: Unpinned action
- **WHEN** a workflow uses an action by tag instead of commit hash
- **THEN** `actions-check` fails and names the workflow and step

#### Scenario: Stale lock file
- **WHEN** `Cargo.toml` changes without `Cargo.lock`
- **THEN** `lock-check` fails
