## ADDED Requirements

### Requirement: The owner is code owner only of what goes out under their name
`.github/CODEOWNERS` SHALL name the owner only for `/gallery/`, `/.github/`, `/modules/**/supply-chain/`,
`/scripts/check/vet.ts`, `/deny.toml`, `/.gitleaks.toml`, `/.gitleaksignore`, `/lefthook.yml`,
`/pnpm-workspace.yaml`, `/.npmrc` and `/.cargo/config.toml` (ADR 0026).
It SHALL NOT give every file an owner, and no module SHALL have a `CODEOWNERS` file of its own. `just check`
SHALL fail on either.

#### Scenario: OpenSpec supply-chain specs
- **GIVEN** a pull request that changes only `openspec/changes/<change>/specs/repo/supply-chain/spec.md`
- **WHEN** GitHub matches it against `.github/CODEOWNERS`
- **THEN** it has no code owner, while a change to `modules/earful/supply-chain/audits.toml` has the owner

#### Scenario: Default owner
- **GIVEN** `.github/CODEOWNERS` has a line `* @dafrick`, or another pattern that matches every file such as `**/*`
- **WHEN** `just check` runs
- **THEN** it fails with `docs-check` and names the line

#### Scenario: Catch-all line without an owner
- **GIVEN** `.github/CODEOWNERS` has a line `*` with no owner
- **WHEN** `just check` runs
- **THEN** `docs-check` passes

#### Scenario: Module code owner file
- **GIVEN** a file `modules/earful/CODEOWNERS`
- **WHEN** `just check` runs
- **THEN** it fails with `docs-check`, names the file and says to use `.github/CODEOWNERS`

#### Scenario: New module
- **WHEN** a contributor adds `modules/example/` with its README, CONTRIBUTING, AGENTS.md and CLAUDE.md
- **THEN** `docs-check` passes without a `CODEOWNERS` in it
