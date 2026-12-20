# Tasks

Three pull requests, each test-first.

## 1. The quick pre-push check

- [x] 1.1 `scripts/check/quick.ts` with its tests (design 1, 2), `just quick-check`, module names for `fmt-check` and
  `lint-check`, and the pre-push hook on `quick-check`

## 2. CI by changed paths

- [ ] 2.1 The `code` filter and `quick-check` for other pull requests, the release dry runs' paths and nightly run,
  the model-test paths, CodeQL off pull requests, and the `required` rule (design 3)
- [ ] 2.2 Caches saved only from `main`, and the `cargo-target` key split (design 4)

## 3. Rebase only when it matters

- [ ] 3.1 The rebase script with its tests and `just rebase-verify` (design 6)
- [ ] 3.2 `main-red.yml` (design 6)
- [ ] 3.3 AGENTS.md and CONTRIBUTING.md
- [ ] 3.4 Archive this change
