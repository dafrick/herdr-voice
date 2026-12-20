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
- [x] 2.5 One capture for a screenshot after no input that matches the last settled frame (design 8)

## 3. Rebase only when it matters

- [ ] 3.1 The rebase script with its tests and `just rebase-verify` (design 6)
- [ ] 3.2 `main-red.yml` (design 6)
- [ ] 3.3 AGENTS.md and CONTRIBUTING.md
- [ ] 3.4 Archive this change
