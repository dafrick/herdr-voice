## ADDED Requirements

### Requirement: The owner is code owner only of what goes out under their name
`.github/CODEOWNERS` SHALL name the owner only for the gallery folder, `.github/` and every `supply-chain/` folder
(ADR 0026). It SHALL NOT give every file an owner, and no module SHALL have a `CODEOWNERS` file of its own.
`just check` SHALL fail on either.

#### Scenario: Default owner
- **GIVEN** `.github/CODEOWNERS` has a line `* @dafrick`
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
