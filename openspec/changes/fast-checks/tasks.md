# Tasks

Three pull requests, each test-first.

## 1. The quick pre-push check

- [x] 1.1 `scripts/check/quick.ts` with its tests (design 1, 2), `just quick-check`, module names for `fmt-check` and
  `lint-check`, and the pre-push hook on `quick-check`

## 2. CI by changed paths

- [x] 2.1 `just pr-check` for pull requests, the release dry runs' paths, the mod's dry run as a `ci.yml` job behind
  `required`, the model-test paths, CodeQL off pull requests, and the `required` rule (design 3)
- [x] 2.2 Caches saved only from `main`, and the `cargo-target` key split (design 4)
- [x] 2.3 A cheaper quick-check: no journeys in its fallback, the justfile by changed recipe, scripts by the checks
  that use them, `suppress-check --markers-only` in the text checks (design 1), and a rebased push diffed from the
  merge base with a fetched `origin/main`, the fetch cut off after a minute (design 2)
- [x] 2.5 Raw frames in the settle, compared at full size; only the settled frame encoded (design 8)

- [x] 2.4 The journeys in shards and a merge job (design 7)
- [x] 2.6 Six shards by path: blob reports, replayed through the journey reporter at the merge (design 7)

## 3. Rebase only when it matters

- [x] 3.1 The rebase script with its tests, `just rebase-verify` and the base CI records (design 6)
- [x] 3.2 The `main-red` job in each workflow that runs on a push to `main` (design 6)
- [x] 3.3 AGENTS.md and CONTRIBUTING.md
- [ ] 3.4 Archive this change
