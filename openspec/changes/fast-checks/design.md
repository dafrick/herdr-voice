# Design

## Context

Measured on 2026-12-20 from the last 100 CI runs and one local run:

- `just check` on an idle 8-core machine with a warm build and no journey selected: 2 min 48 s. With a code change
  it also runs every journey, 25 to 32 minutes of it.
- CI's `check` job: 3 to 4 minutes on docs and `main`, 28 to 36 minutes on code pull requests. The extra time is
  `journey-check` (1,300 to 1,950 s); the Rust build cache was restored in every run looked at. An exact miss of the
  `cargo-target` key (a `Cargo.lock` change) cost 1 to 2 minutes, not 30. The 83-minute run was a failed attempt and
  its re-run.
- The repository's Actions caches hold 10.1 GB, over GitHub's 10 GB limit, so the oldest entries are evicted. Pull
  requests save their own copies: the Nix store (1.75 GB each, from `cache-nix-action`, which saves by default) and
  the models (259 MB each). An evicted `main` cache is what makes a run truly cold.
- The `main` ruleset requires branches to be up to date (`strict_required_status_checks_policy`). That, not CI, is
  what sends every open pull request round again after each merge.
- CodeQL is the advanced setup, `.github/workflows/codeql.yml`; default setup is off.

## Decisions

### 1. One mapping, in `scripts/check/quick.ts`

`plan(paths, context)` is a pure function. Each changed path takes the first group that matches:

1. **Full suite** (`fullSuite`): justfiles, the flake and `nix/`, the toolchain, `.cargo/`, the dev container,
   `scripts/check/` and `scripts/lib/`, `.github/`, the hooks, every lock file and `package.json`, and the settings
   of cargo-deny, gitleaks and git. So does every script a check runs or imports (`checkScriptsIn`: the check
   scripts and `checkEntries`, followed through their imports), such as `scripts/dev.ts`, `scripts/release.ts` and
   `scripts/journeys/select.ts`, which quick-check itself relies on. A path no rule names lands here too, and the
   output names it.
2. **Rules** (`rules`). They add up: a path runs the steps of every rule that matches it, so the protocol's
   `Cargo.toml` runs both the protocol checks and the dependency checks. Docs, plans and records run nothing beyond
   the text checks; Earful's supply chain runs `vet-check`; its protocol runs the schema and client checks; a
   manifest runs the dependency checks; the mod runs its tests and herdr-app's checks.
3. **Fallbacks**, only for a path no rule matched: the mod's other files run its tests, the other scripts run
   `script-test` and `script-type-check`, and any other file of a module with a `Cargo.toml` runs that module's
   rustfmt, clippy and tests, `cli-check` and `protocol-needs-check` (and for Earful `aws-lc-check`).

The text checks (`alwaysRun`: lock, spec, adr, docs, module, just, secrets, suppress and timing) run on every push.
Each reads the whole tree in seconds, so they run in full rather than on the changed files; that is stricter and
needs no file arguments. No changed path at all runs the full suite: quick-check never runs less because it found
nothing.

Granularity is the module, not the crate: Earful's crates depend on one another and `earful-test` is one recipe.
`fmt-check` and `lint-check` take module names; with none they check every module, as `just check` calls them.

Steps run in the order of `check_steps`, with `test` expanded into its parts. Tests on the real repo keep the
mapping whole in both directions: every tracked file is known, every step a rule names is in `check_steps`, every
step of `check_steps` has a rule or is CI's alone (`ciOnly`: `journey-check`), and `checkEntries` names every script
a check recipe runs.

### 2. What changed

In the hook, what is pushed: lefthook passes git's refs on stdin (`use_stdin`) to `just quick-check --stdin`, which
reads stdin only with that flag, so run by hand it never waits on a terminal or an open pipe. Each pushed commit is
diffed against its merge base with `origin/main`, as CI sees the branch, so a change an earlier push brought is
checked again, and against the remote's old commit when git has it, plus the working tree's changes, since the
checks run on the working tree. A pushed ref that is not HEAD, a tag, or a diff git cannot
make runs the full suite; a push that only deletes refs checks nothing. Run by hand, `just quick-check` uses the same
rule as the journey selection (`changedFiles` in `scripts/journeys/select.ts`): the diff from the merge base of HEAD
with `origin/main`, with the working tree and untracked files. Without `origin/main` the full suite runs.

### 3. CI by changed paths

On `main` the `check` job runs `just check`. On a pull request it runs `just pr-check`, the same mapping in another
mode: when every changed path asks only for light checks (docs, plans, records, the supply chain, the change logs) and
the journey selection (`scripts/journeys/select.ts`) runs no journey for it, it runs the quick plan, which includes
the text checks, the secrets scan and `vet-check`; any code change, a module's demo GIF, any fail-safe path, or no
change at all runs `just check`. One mapping serves the hook and CI, and it agrees with the journey selection.

Every check that can block a merge is a job of `ci.yml`, so `required`, the one check the ruleset requires, covers
it: a path-filtered workflow reports nothing when its filter misses, so it cannot be required itself. The model tests
(the `models` filter, equal to `PATHS`: the engine and transcription, the model catalogue, the audio conversion that
feeds the engine, the model tests and their shared helpers, Earful's dependencies, the flake, the toolchain, the
recipes and the workflows) and the aws-lc advisory watch get a job there each; `model-test.yml` and
`advisories.yml` keep only their nightly and weekly runs. `required` passes a job skipped because its filter
matched nothing, and fails one that ran and failed.

The release dry runs stay separate workflows, on pull requests that change any workflow, the justfile, what their
scripts import (`actions-check` keeps the paths covering the import graph of `scripts/release.ts` and, for the mod,
`scripts/check/mod.ts`), and the build, packaging, lock and Cargo files. They are not required, and not scheduled,
until switch-to-transcribe-cpp lands: Earful's build refuses whisper-rs before that (ADR 0022), so it would fail every
time. That change makes them required (by moving their dry run into `ci.yml`) and adds the nightly run on `main`,
skipped when `main` has not moved since the last green run and reported through `scripts/ci-issue.ts`.

CodeQL runs on `main` and weekly, not on pull requests: `actions-check` (zizmor) covers workflows before the merge.

This does not make a code pull request fast: its `check` job still runs every journey it selects, about 26 of its
30 to 35 minutes. Cutting that (shards, selection by module, the slow journeys) is a follow-up, measured first.

### 4. Caches saved only from `main`

The Nix store, the Rust build and the models are restored on pull requests and saved only by runs on `main`, so the
repository stays under 10 GB and `main`'s entries are not evicted. The `cargo-target` key splits into the toolchain
part and the lock part: a run whose lock files changed restores the newest build of the same toolchain, compilers and
flake, which is safe, since only the C toolchain makes an old build unsafe, and Cargo rebuilds what the lock changed.

### 5. Merge queue

Not available: GitHub offers the merge queue only to repositories owned by an organization. The repository is owned
by a personal account.

### 6. Rebase only when it matters

`just rebase-verify <pr>` finds the `main` commit the pull request's latest CI run tested (the newest `main` commit
before the run started), the files `main` changed since, and the files the pull request changes. A rebase is needed
when the two sets share a file, or when `main`'s changes include a full-suite path (decision 1). Otherwise CI's
result still holds and the pull request can merge as it is. This only helps once the owner turns off "Require
branches to be up to date" in the `main` ruleset.

A semantic conflict between unrelated files can still turn `main` red. `main-red.yml` runs when CI completes on
`main` with a failure and opens one issue labelled `main-red`, assigned to the owner, or comments on the open one.
It has `issues: write` only, checks out `main`, and runs no pull request code.

## Risks

- A wrong rule hides a broken check until CI. CI runs every affected check on the pull request, so nothing broken
  merges; the unknown-file test and the fail-safe paths keep the gap small.
- Without CodeQL on pull requests a finding shows up after the merge, on `main`.
