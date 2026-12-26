# Design

## Context

ADR 0026 sets the rule (restating ADR 0003). The repository settings are applied by hand by the owner; agents'
tokens cannot change them.

## Decisions

1. **Paths, not modules.** The owner's paths are what installs (`gallery/`), what can publish (`.github/`) and what
   carries their name (`**/supply-chain/`, in any module). None is a module's own concern, and the supply-chain
   folders already sit in several modules, so the per-module `CODEOWNERS` files and their generator go instead of
   being emptied. A split-out repo writes its own `.github/CODEOWNERS` from ADR 0026.
2. **No default owner.** A path without a line has no code owner. The `main` ruleset's "require review from code
   owners" then asks for the owner only where a line names them; elsewhere one approving review from anyone with
   write access (the agent account) is enough. A catch-all line without an owner (`*` alone) is allowed: it owns
   nothing.
3. **What `docs-check` enforces.** A module `CODEOWNERS` file fails (`docs.module-codeowners`), since GitHub ignores
   it and it would mislead; so does a catch-all pattern with an owner in `.github/CODEOWNERS`
   (`docs.codeowners-default`), the one mistake that would put the owner back on every pull request. Which paths
   the owner keeps is review's job (ADR 0002), as `.github/CODEOWNERS` is itself under `/.github/`.
4. **Releases stay out of CODEOWNERS.** A release is a tag, not a pull request, so code owners cannot gate it. The
   `release` environment gets the owner as required reviewer with no admin bypass; the tag ruleset keeps tags from
   being moved or deleted.
5. **Authors and approvers differ.** GitHub does not count the author's own review. Today the coordinator opens
   pull requests with the owner's token, so the owner could not approve a change on their own paths, and the agent
   account could not approve a change it opened. Pull requests are therefore opened by an account that is neither
   the owner nor the approving agent account (owner decision, task 2.6).
6. **`vet-check`** takes the audit approvers from the handles in `.github/CODEOWNERS` (`record-audit-reviews`). The
   owner stays named there, so nothing changes; the agent account MUST NOT be added as a code owner, or it would
   become an audit approver.

## Risks / Trade-offs

- ADRs, specs, lock files, justfiles and scripts no longer need the owner. The checks (`adr-check` still blocks a
  Proposed ADR), the security review and the agent review carry that weight.
- Until the agent account exists and the settings are applied, the ruleset is unchanged and nothing changes in
  practice.
