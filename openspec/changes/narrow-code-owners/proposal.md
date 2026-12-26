# Proposal

## Why

`.github/CODEOWNERS` makes the owner (@dafrick) the code owner of every file. Once the `main` ruleset enforces code
owner review, every pull request would wait for the one person, though agents do most of the work and most changes
do not need them. On 2026-12-26 the owner decided to approve themself only what goes out under their name or can
publish, and to let a separate agent account (not yet created) approve everything else.

## What Changes

- `.github/CODEOWNERS` names the owner only for `/gallery/` (what gallery installs get), `/.github/` (workflows can
  publish; this file included) and `**/supply-chain/` (cargo-vet audits carry the owner's name, ADR 0020). There
  is no default owner, so every other path merges on any approving review with write access.
- Releases are approved by the owner in the `release` environment, not through code owners.
- The module `CODEOWNERS` files, the generated section of `.github/CODEOWNERS`, `just codeowners-gen` and its
  script go: the owner's paths are kinds of path, not modules, and GitHub reads one file.
- `docs-check` fails on a module `CODEOWNERS` file and on a default owner (`*` and the like) in
  `.github/CODEOWNERS`, and no longer requires a module `CODEOWNERS`.
- ADR 0026 restates ADR 0003 with the new code owner rule and supersedes it.
- The owner checklist (`add-repo-foundation` design 5) lists the settings that make this real once the agent
  account exists; the docs that said a code owner approves every change say who approves what.

## Capabilities

### New Capabilities

- `repo/code-owners`: the owner is code owner only of the gallery folder, `.github/` and the supply-chain records;
  there is no default owner and no module code owner file.

### Modified Capabilities

None. (`add-repo-foundation`'s "Repo and module documents" requirement, not yet archived, drops the module
`CODEOWNERS` and the generator in place.)

## Impact

`.github/CODEOWNERS`, `modules/*/CODEOWNERS` (removed), `scripts/codeowners.ts` and its test (removed), the
`codeowners-gen` recipe (removed), `scripts/check/docs.ts` and its test, ADR 0003 and ADR 0026,
`CONTRIBUTING.md`, `docs/architecture.md`, `openspec/changes/add-repo-foundation/` (design 2f, 3a and 5, the
documents requirement). Repository settings, applied by the owner (tasks, group 2).
