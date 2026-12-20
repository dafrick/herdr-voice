# Proposal

## Why

Every push runs the full `just check` in the pre-push hook: about 28 steps, every test, and on a code change every
journey (25 to 30 minutes on an idle machine, longer on the shared one). CI then runs it all again, and also both
release dry runs (about 26 minutes each), the model tests (about 10) and CodeQL (about 5). The `main` ruleset requires
branches to be up to date, so every merge sends each open pull request round again: a rebase, a full local check and
a full CI run. A docs pull request takes about 40 minutes from push to merge.

The owner approved a plan to make this fast, and made it the top priority: under 10 minutes for a docs pull request,
one CI round for a code one, and `main` kept green.

## What Changes

- **The pre-push hook runs `just quick-check`.** It runs only the checks the changed files can affect: formatting,
  clippy and tests of the modules that changed, the script tests when scripts changed, the mod's checks when the mod
  changed, and the cheap repo-wide text checks always. Journeys and model tests never run there. A path it does not
  know, or a change to the commands, the environment, the checks, CI, the hooks or a lock file, runs the full `just
  check`. `just check` stays the full suite.
- **CI stays the full gate, but runs jobs by changed paths.** Tests and journeys run when code changes; release dry
  runs when release, build, packaging, lock or Cargo files change, and every night on `main`; model tests when the
  engine, transcription or the model catalogue change; CodeQL on `main` and weekly. The `required` job passes when a
  job was skipped by its paths and fails when any job that ran failed. Caches are saved only from `main`, so pull
  requests stop pushing `main`'s caches out of the 10 GB limit.
- **Rebase only when it matters.** GitHub's merge queue is not available to a repository owned by a personal
  account. Instead, `just rebase-verify <pr>` says whether a pull request must be rebased before it merges: when it
  touches files `main` changed since CI tested it, or when `main` changed something every check depends on. A
  workflow opens or updates one `main-red` issue, assigned to the owner, when CI fails on `main`.

## Capabilities

### New Capabilities

- `repo/fast-checks`: what the pre-push hook runs, when CI runs each job, and when a pull request needs a rebase.

### Modified Capabilities

None.

## Impact

- **New:** `scripts/check/quick.ts` and its tests, `just quick-check`; the rebase script and `just rebase-verify`;
  `.github/workflows/main-red.yml`.
- **Changed:** `lefthook.yml`, `justfile` (`fmt-check` and `lint-check` take module names), `scripts/check/rust.ts`,
  `scripts/check/just.ts`, `.github/workflows/*`, `modules/earful/tests/models/PATHS`, AGENTS.md, CONTRIBUTING.md.
- **The owner:** turns off "Require branches to be up to date before merging" in the `main` ruleset once the rebase
  script lands (design 6).
