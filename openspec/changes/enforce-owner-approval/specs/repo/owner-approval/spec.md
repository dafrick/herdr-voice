## ADDED Requirements

### Requirement: Owned paths need the owner's approval of the latest commit
The `owner-approval` check SHALL fail on a pull request that changes, adds, removes or renames a path that
`.github/CODEOWNERS` on the base branch gives @dafrick, unless @dafrick's latest approval, request for changes or
dismissal is an approval of the pull request's current head commit. It SHALL pass at once on a pull request that
touches no such path. It SHALL run the base branch's version of its logic and SHALL NOT check out or run the pull
request's code.

#### Scenario: No owned path
- **WHEN** a pull request changes only `modules/earful/src/main.rs`
- **THEN** `owner-approval` passes without reading reviews

#### Scenario: Owned path without approval
- **WHEN** a pull request changes `.github/workflows/ci.yml` and @dafrick has not approved it
- **THEN** `owner-approval` fails, names `.github/workflows/ci.yml` and says it needs @dafrick's approval on the
  latest commit

#### Scenario: Approval of an older commit
- **GIVEN** @dafrick approved a pull request that changes `deny.toml`
- **WHEN** a new commit is pushed to it
- **THEN** `owner-approval` fails on the new commit until @dafrick approves that one

#### Scenario: A review re-runs the check
- **WHEN** @dafrick approves the head commit of a pull request that changes `gallery/`
- **THEN** the `owner-approval` run of that commit runs again and passes
