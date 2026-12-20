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
`just quick-check` SHALL run every check of `just check` but the journeys when a changed path matches no rule, when
the changed files cannot be found or none are, when a pushed ref is a tag or not HEAD, or when the change touches
`flake.nix`, `flake.lock`, `nix/`, the toolchain, a script quick-check itself imports, the hook setup, a lock file, a
security tool's settings, or in a justfile the `check` or `quick-check` recipe, a setting, a variable or an import.

#### Scenario: An unknown path
- **GIVEN** a branch that adds a file under a folder no rule names
- **WHEN** it is pushed
- **THEN** every check but the journeys runs, and the output names the file

### Requirement: Quick check maps scripts and recipes to the checks that use them
A changed script SHALL run every check that runs or imports it, directly or through other files. A changed recipe
SHALL run the checks that are it, depend on it or that it depends on, with `just-check` and the checks that read the
justfile.

#### Scenario: A new recipe
- **GIVEN** a branch that adds one recipe to the justfile that no check depends on
- **WHEN** it is pushed
- **THEN** `just-check`, the checks that read the justfile and the text checks run, and no Rust test or journey

#### Scenario: A check script
- **GIVEN** a branch that changes `scripts/check/docs.ts`
- **WHEN** it is pushed
- **THEN** `docs-check`, the script tests and the text checks run

### Requirement: CI gates on every check whose inputs changed
CI SHALL run every check of `just check` whose inputs a pull request changes, and the security checks (secrets,
cargo-vet, cargo-deny, workflows) whenever their inputs change. The `required` job SHALL fail when a job that ran
failed, and pass when the other jobs passed or were skipped by their paths.

#### Scenario: A docs pull request
- **GIVEN** a pull request that changes only docs
- **WHEN** CI runs
- **THEN** it runs the text checks and the secrets scan, skips the Rust tests, journeys, release dry runs and model
  tests, and `required` passes

### Requirement: CI runs the journeys in shards
CI SHALL run the journeys it selects in six jobs at once, each a set of paths that every job computes the same way,
and one more job SHALL merge them as one run: the storyboards and the shared-step check over every path, then a shard
that failed or did not report, a selected path that did not run or ran twice, the demo GIF and the smoke coverage.

#### Scenario: A shard that did not report
- **GIVEN** a pull request whose journeys run in six shards
- **WHEN** one shard's job stops before it writes its report
- **THEN** the merge fails, naming the shard, and `required` fails

#### Scenario: A shared step that differs between shards
- **GIVEN** two paths of one journey that run in different shards
- **WHEN** their shared first step looks different
- **THEN** the merge fails with the same message one run gives

### Requirement: A rebase only when it matters
`just rebase-verify <pr>` SHALL compare the pull request with the `main` its CI run recorded as tested, and SHALL
ask for a rebase when the run recorded none, or when the two may meet: a shared file, a check both sides' files run
beyond the text checks, a unique name both take, a path every check depends on on either side, or a file `main`
deleted or renamed. Otherwise it SHALL say no rebase is needed.

#### Scenario: Unrelated changes on main
- **GIVEN** a docs pull request, and a merge to `main` since its CI that changed only Earful's code
- **WHEN** the coordinator runs `just rebase-verify` on it
- **THEN** it says no rebase is needed

#### Scenario: Two edits in one crate
- **GIVEN** a pull request that changes one file of Earful's crate, and a merge to `main` that changed another
- **WHEN** the coordinator runs `just rebase-verify` on it
- **THEN** it says a rebase is needed

#### Scenario: Two ADRs with one number
- **GIVEN** a pull request that adds ADR 0024, and a merge to `main` that added another ADR 0024
- **WHEN** the coordinator runs `just rebase-verify` on it
- **THEN** it says a rebase is needed

### Requirement: A red main opens one issue
A failed run on `main` of a workflow that runs on a push to `main` SHALL open, or comment on, one open issue labelled
`main-red`, assigned to the owner.

#### Scenario: CodeQL fails on main
- **GIVEN** an open `main-red` issue
- **WHEN** CodeQL fails on a push to `main`
- **THEN** the run comments on that issue and opens no other
