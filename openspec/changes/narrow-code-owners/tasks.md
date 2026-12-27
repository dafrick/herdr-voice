# Tasks

## 1. Code owners in the repo

- [x] 1.1 Tests first: `docs-check` fails on a module `CODEOWNERS` and on a default owner (every catch-all pattern,
  `**/*` and `/**/*` included), allows a catch-all line without an owner, and no longer requires a module
  `CODEOWNERS`
- [x] 1.2 `docs-check` rules `docs.module-codeowners` and `docs.codeowners-default`; remove `scripts/codeowners.ts`,
  its test, `just codeowners-gen`, `modules/*/CODEOWNERS` and `module-check`'s `CODEOWNERS` exclusion
- [x] 1.3 `.github/CODEOWNERS`: the owner for `/gallery/`, `/.github/`, `/modules/**/supply-chain/`,
  `/scripts/check/vet.ts`, `/deny.toml`, `/.gitleaks.toml`, `/.gitleaksignore`, `/lefthook.yml`,
  `/pnpm-workspace.yaml`, `/.npmrc` and `/.cargo/config.toml` only; `deny.toml`'s header says who approves it
- [x] 1.4 ADR 0026 supersedes ADR 0003 and says what "code owners review" in ADR 0002 and ADR 0005 means now;
  `CONTRIBUTING.md`, `docs/architecture.md` and `add-repo-foundation` (design 2f, 3a, 5 and its documents
  requirement) say who approves what

## 2. Repository settings (the owner, once the agent account exists)

- [ ] 2.1 Create the agent account and give it the Write role on the repository (not Maintain or Admin), with
  two-factor authentication; do not add it to `.github/CODEOWNERS`
- [ ] 2.2 `main` ruleset: require a pull request with 0 required approvals, "Require review from Code Owners" on,
  and the checks of `add-repo-foundation` design 3a; remove the Repository admin bypass, or keep it only for the
  owner's own emergencies (owner decision)
- [ ] 2.3 Environment `release`: the owner as required reviewer, "Prevent self-review" off (the owner may approve a
  run they started), "Allow administrators to bypass configured protection rules" off; deployment tags `earful-v*`
  and `herdr-voice-v*` only
- [ ] 2.4 Tag ruleset `release tags` (`earful-v*`, `herdr-voice-v*`): restrict creations, updates and deletions,
  block force pushes; decide whether the agent account joins the bypass list so it can push release tags (each
  publish still waits for the owner in `release`)
- [ ] 2.5 Add CodeQL's `analyze (rust)`, `analyze (javascript-typescript)` and `analyze (actions)` to the `main`
  ruleset's required checks
- [ ] 2.6 The coordinator opens pull requests with the agent account's token, not the owner's, and keeps the
  independent agent review as a required step before every merge (design 3, 7)
- [ ] 2.7 Verify: a pull request from the agent account that changes only `modules/earful/crates/` merges on green
  checks; one that changes `.github/`, `gallery/`, a module's `supply-chain/` folder, `scripts/check/vet.ts`,
  `deny.toml`, `.gitleaks.toml`, `.gitleaksignore`, `lefthook.yml`, `pnpm-workspace.yaml`, `.npmrc` or
  `.cargo/config.toml` waits for the owner; a release tag's `publish` job waits for the owner

## 3. Archive

- [ ] 3.1 Archive the change (`openspec archive narrow-code-owners --yes`) in a pull request of its own
