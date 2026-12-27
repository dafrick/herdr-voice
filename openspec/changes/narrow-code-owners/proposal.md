# Proposal

## Why

`.github/CODEOWNERS` makes the owner (@dafrick) the code owner of every file. Once the `main` ruleset enforces code
owner review, every pull request would wait for the one person, though agents do most of the work and most changes
do not need them. On 2026-12-26 the owner decided to approve themself only what goes out under their name or can
publish, and to let everything else merge on passing checks after an independent agent review. One agent account
(not yet created) opens the pull requests; GitHub requires no approval outside the owner's paths.

## What Changes

- `.github/CODEOWNERS` names the owner only for `/gallery/` (what gallery installs get), `/.github/` (workflows can
  publish; this file included), `/modules/**/supply-chain/` (cargo-vet audits carry the owner's name, ADR 0020) and
  `/scripts/check/vet.ts` (the check that enforces them and takes their approvers from `.github/CODEOWNERS`), and
  the security tools', hooks', JavaScript installs' and Cargo builds' settings (`/deny.toml`, `/.gitleaks.toml`,
  `/.gitleaksignore`, which gitleaks reads on its own, `/lefthook.yml`, `/pnpm-workspace.yaml`, which decides which
  packages may run install scripts, `/.npmrc`, the registry and install scripts, and `/.cargo/config.toml`, which
  forces the bundled crypto build). `/.gitleaksignore` and `/.npmrc` do not exist yet; owning them gates their
  creation. There is no default owner; every other path merges on the checks after the coordinator's independent
  agent review.
- Releases are approved by the owner in the `release` environment, not through code owners.
- The module `CODEOWNERS` files, the generated section of `.github/CODEOWNERS`, `just codeowners-gen` and its
  script go: the owner's paths are kinds of path, not modules, and GitHub reads one file.
- `docs-check` fails on a module `CODEOWNERS` file and on a default owner (`*` and the like) in
  `.github/CODEOWNERS`, and no longer requires a module `CODEOWNERS`.
- ADR 0026 restates ADR 0003 with the new code owner rule and supersedes it, and says what "code owners review" in
  ADR 0002 and ADR 0005 now means.
- The owner checklist (`add-repo-foundation` design 5) lists the settings that make this real once the agent
  account exists; the docs that said a code owner approves every change say who approves what.

## Capabilities

### New Capabilities

- `repo/code-owners`: the owner is code owner only of the gallery folder, `.github/`, the modules' supply-chain
  records and their check, and the security tools', hooks', JavaScript installs' and Cargo builds' settings; there
  is no default owner and no module code owner file.

### Modified Capabilities

None. (`add-repo-foundation`'s "Repo and module documents" requirement, not yet archived, drops the module
`CODEOWNERS` and the generator in place.)

## Impact

`.github/CODEOWNERS`, `modules/*/CODEOWNERS` (removed), `scripts/codeowners.ts` and its test (removed), the
`codeowners-gen` recipe (removed), `scripts/check/docs.ts` and its test, `scripts/check/module.ts`, `deny.toml`'s
header, ADR 0003 and ADR 0026,
`CONTRIBUTING.md`, `docs/architecture.md`, `openspec/changes/add-repo-foundation/` (design 2f, 3a and 5, the
documents requirement). Repository settings, applied by the owner (tasks, group 2).
