## ADDED Requirements

### Requirement: The pre-push hook runs the affected checks
The pre-push hook SHALL run `just quick-check`, which runs, in the order of `just check`, the checks the pushed
commits and the working tree's changes can affect, and the cheap repo-wide text checks. It SHALL NOT run journeys or
model tests. One script SHALL hold the mapping from paths to checks, with unit tests. `just check` SHALL remain the
full suite.

#### Scenario: A docs change
- **GIVEN** a branch that changes only Markdown files
- **WHEN** it is pushed
- **THEN** the hook runs only the text checks, and no Rust build, test or journey

#### Scenario: A change in one Rust module
- **GIVEN** a branch that changes a file in `modules/clerical/src/`
- **WHEN** it is pushed
- **THEN** the hook runs rustfmt, clippy and the tests of clerical only, and the text checks

### Requirement: Quick check fails safe
`just quick-check` SHALL run the full `just check` when a changed path matches no rule, when the changed files cannot
be found or none are, when a pushed ref is a tag or not HEAD, or when the change touches a justfile, `flake.nix`,
`flake.lock`, `nix/`, the toolchain, `scripts/check/`, `scripts/lib/`, a script a check runs or imports, `.github/`,
the hook setup, a lock file or a security tool's settings.

#### Scenario: An unknown path
- **GIVEN** a branch that adds a file under a folder no rule names
- **WHEN** it is pushed
- **THEN** the full `just check` runs, and the output names the file

### Requirement: CI gates on every check whose inputs changed
CI SHALL run every check of `just check` whose inputs a pull request changes, and the security checks (secrets,
cargo-vet, cargo-deny, workflows) whenever their inputs change. The `required` job SHALL fail when a job that ran
failed, and pass when the other jobs passed or were skipped by their paths.

#### Scenario: A docs pull request
- **GIVEN** a pull request that changes only docs
- **WHEN** CI runs
- **THEN** it runs the text checks and the secrets scan, skips the Rust tests, journeys, release dry runs and model
  tests, and `required` passes

### Requirement: A rebase only when it matters
`just rebase-verify <pr>` SHALL say a rebase is needed when the pull request touches a file `main` changed since the
commit its CI tested, or when `main` changed since then a path that runs the full suite, and SHALL say none is needed
otherwise. A failed CI run on `main` SHALL open, or comment on, one open issue labelled `main-red`, assigned to the
owner.

#### Scenario: Unrelated changes on main
- **GIVEN** a docs pull request, and a merge to `main` since its CI that changed only Earful's code
- **WHEN** the coordinator runs `just rebase-verify` on it
- **THEN** it says no rebase is needed

#### Scenario: A script a check imports
- **GIVEN** a branch that changes `scripts/dev.ts`, which `mod-check` imports
- **WHEN** it is pushed
- **THEN** the full `just check` runs
