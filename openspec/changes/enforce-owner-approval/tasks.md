# Tasks

## 1. The check

- [x] 1.1 Tests first: the decision script passes a pull request that touches no owned path, fails one that does
  without the owner's approval of the head commit and names the files, reads every page, counts renames, fails
  closed, matches CODEOWNERS patterns as GitHub does; the re-run script re-runs the latest run of the head commit
- [x] 1.2 `owner-approval.yml` and `owner-approval-rerun.yml`; `actions-check` allows their inline scripts only
  (`actions.inline-script`); `suppress-check` asks a reason of zizmor ignore comments; CONTRIBUTING says what the
  check does and what it does not stop

## 2. Repository settings

- [ ] 2.1 Add `owner-approval` to the `main` ruleset's required checks
- [ ] 2.2 Verify on real pull requests: one that changes an owned path stays blocked until the owner approves its
  latest commit, a push after the approval blocks it again, and a review re-runs the check

## 3. Archive

- [ ] 3.1 Archive the change (`openspec archive enforce-owner-approval --yes`) in a pull request of its own
