# Design

## Context

ADR 0026 sets the rule (restating ADR 0003). The repository settings are applied by hand by the owner; agents'
tokens cannot change them. The owner's decisions of 2026-12-26: the owner approves the gallery folder, `.github/`,
the supply-chain records, the security tools' and hooks' settings, and releases; one agent account opens the pull
requests; GitHub requires no other approval. On 2026-12-27, accepting ADR 0026, the owner added the cargo-vet check
(`scripts/check/vet.ts`) and `pnpm-workspace.yaml`; after the review of #174 the same day they added
`.gitleaksignore`, `.npmrc` and `.cargo/config.toml`.

## Decisions

1. **Paths, not modules.** The owner's paths are what installs (`gallery/`), what can publish (`.github/`), what
   carries their name (`/modules/**/supply-chain/`, in any module but not the OpenSpec specs of that name, and
   `scripts/check/vet.ts`, which enforces those audits and takes their approvers from `.github/CODEOWNERS`) and what
   decides what the checks and builds let through (`deny.toml`, `.gitleaks.toml`, `.gitleaksignore`, which gitleaks
   reads on its own, so one new file could silence the secret scan, `lefthook.yml`, `pnpm-workspace.yaml` and
   `.npmrc`, which decide which JavaScript packages may run install scripts and where they come from, and
   `.cargo/config.toml`, which forces the bundled crypto build). A path that does not exist yet is owned on purpose:
   owning it gates its creation. None is a module's own concern, and the supply-chain folders already sit in several
   modules, so the per-module `CODEOWNERS` files and their generator go instead of being emptied. A split-out repo
   writes its own `.github/CODEOWNERS` from ADR 0026.
2. **No default owner, no required approval elsewhere.** A path without a line has no code owner. The `main`
   ruleset has 0 required approvals and "Require review from Code Owners" on: a pull request that touches an owned
   path waits for the owner, and every other one merges on passing checks. A catch-all line without an owner (`*`
   alone) is allowed: it owns nothing.
3. **The agent review is a process step, not a GitHub rule.** Every pull request gets an independent agent review
   (an agent that did not write the change) before the coordinator merges it, and merges only with no open
   findings. GitHub cannot enforce this with one agent account, since an author's own review does not count;
   enforcing it would need a second agent account to approve (ADR 0026, option 8), which the owner turned down.
4. **What "code owners review" in Accepted records means now.** ADR 0002 has tool-settings changes reviewed by
   code owners, and ADR 0005 requires review "including code owners", both pointing at ADR 0003. ADR 0026 says
   how they read: the owner's approval for an owned path (the dependency and secret checks' settings and the hooks
   among them), and the independent agent review for the other tools' settings (clippy, rustfmt, the custom
   checks' lists) and everything else. ADR 0002 and ADR 0005 are not rewritten.
5. **What `docs-check` enforces.** A module `CODEOWNERS` file fails (`docs.module-codeowners`), since GitHub ignores
   it and it would mislead; so does a catch-all pattern with an owner in `.github/CODEOWNERS` (`*`, `**`, `/`,
   `/*`, `/**`, `**/*`, `/**/*`: `docs.codeowners-default`), the one mistake that would put the owner back on every
   pull request. Which paths the owner keeps is review's job (ADR 0002), as `.github/CODEOWNERS` is itself under
   `/.github/`.
6. **Releases stay out of CODEOWNERS.** A release is a tag, not a pull request, so code owners cannot gate it. The
   `release` environment gets the owner as required reviewer with no admin bypass and "Prevent self-review" off;
   the tag ruleset keeps tags from being moved or deleted.
7. **The agent account opens the pull requests.** Today the coordinator opens them with the owner's token, so the
   owner could not approve a change to their own paths (GitHub does not count an author's own review). With the
   agent account as author, the owner's approval counts on owned paths, and nothing else needs one.
8. **`vet-check`** takes the audit approvers from the handles in `.github/CODEOWNERS` (`record-audit-reviews`). The
   owner stays named there, so nothing changes; the agent account MUST NOT be added as a code owner, or it would
   become an audit approver.

## Risks / Trade-offs

- ADRs, specs, lock files, justfiles, scripts and the other tools' settings no longer need the owner. The checks
  (`adr-check` still blocks a Proposed ADR), the security review and the agent review carry that weight, and
  GitHub does not enforce the agent review: a coordinator that skips it can merge.
- The workflows are owned, but they run `just` recipes and `scripts/*.ts` that are not, so an agent-reviewed change
  can change what a workflow does, the release workflows included. The `release` environment still holds every
  publish for the owner, but the owner approves a deployment, not the diff behind it.
- Until the agent account exists and the settings are applied, the ruleset is unchanged and nothing changes in
  practice.
