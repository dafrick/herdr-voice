# 0026. Keep one repo as a modular monolith

- Status: Accepted
- Date: 2026-12-26
- Authors: @dafrick
- Scope: `**`
- Change: narrow-code-owners
- Supersedes: [0003](0003-modular-monolith.md)
- Overrides: none
- Enforced by: `docs-check`, `module-check`, review

## Summary

In the context of a service, its first UI and our tools built together, facing slow cross-repo changes now, a
split later and every pull request waiting for the owner, we decided to keep one repo where every folder in
`modules/` is a module with its own version, releases and documents, used only through its published interface,
with the owner as code owner only of what goes out under their name, and not one repo per module nor the owner
approving everything, to achieve fast changes that stay easy to split, accepting module discipline and agent
reviews for most changes.

## Context

This record restates ADR 0003 with one change: who must approve a pull request. Everything else is as ADR 0003
decided.

The repo holds Earful (the dictation service), the herdr-voice mod and `clerical` (our CLI checker, ADR 0004).
The protocol is still moving, so most early changes touch the service and the mod together. Each piece must still
be released on its own: people install Earful without herdr, the mod pins an Earful version (ADR 0016), and
Earful and `clerical` may move to their own repos later (ADR 0004, ADR 0006).

People and agents read the same documents. Agents look for `AGENTS.md`; Claude Code looks for `CLAUDE.md`. Without
a fixed structure, setup steps end up in the README, user help ends up in agent notes, and one rule is written in
three places that drift apart.

Monorepos usually mark their modules by a folder that holds them all (`packages/`, `crates/`), by a marker file in
each one (`go.mod`, `BUILD`), or by a list in a root manifest. A list must be edited for every new module, and a
forgotten marker file makes a module silently not count.

ADR 0003 made the owner the code owner of every file, and required a code owner's review. Agents do most of the
work, so once that review is enforced every pull request waits for the one person. Most changes do not need them:
an agent review, the checks and the security review (ADR 0005) catch what the owner would. A few things do,
because they go out to people under the owner's name, can publish, or decide what the checks let through: what
gallery installs get, the workflows, the releases, the cargo-vet audits that record the owner as the reviewer (ADR
0020) and the check that enforces them, and the settings of the security tools, the hooks, the JavaScript
package installs and the Cargo builds. The owner decided on 2026-12-26 to approve only those. Everything else
merges on passing checks after an independent agent review, which the coordinator's process requires; GitHub does
not.

## Options considered

1. **One repo per module from the start**: clear ownership, but every protocol change becomes pull requests in
   several repos that must land in step.
2. **One repo, one version, no module rules**: simplest, but ties Earful releases to mod releases and makes a
   later split a rewrite.
3. **A modular monolith, modules marked by a marker file**: works anywhere in the tree, but a missing file goes
   unnoticed.
4. **A modular monolith, every folder in `modules/` a module**: one rule anyone can see with `ls modules`; paths
   get one level longer.

For code owners, we also looked at:

5. **The owner owns every file (ADR 0003)**: the owner sees everything, but every pull request waits for them.
6. **The owner owns only what goes out under their name; the rest merges on the checks and an agent review**: the
   owner's time goes where only they can decide; one agent account opens the pull requests, and GitHub asks for no
   approval outside the owner's paths.
7. **Per-module code owner files, as in ADR 0003, naming the owner only where needed**: ownership now follows
   what a path does (installs, publishes, carries a name), not which module it is in, so most module files would
   be empty, and GitHub reads only one file.
8. **As 6, but GitHub requires one approval on every pull request**: the agent review would be enforced, but
   GitHub does not count an author's own review, so it needs a second agent account to approve what the first
   opens.

## Decision

**What a module is.** The code MUST live in one repo. Every folder directly in `modules/` MUST be a module, and
nothing outside `modules/` is one: `modules/earful/`, `modules/herdr-voice/`, `modules/clerical/`. Adding a module
is adding a folder; nothing else lists them.

**Boundaries.**

- A module MAY use another only through that module's published interface (for Earful: the protocol schema and
  the generated clients), never through its source files. Earful MUST NOT depend on any UI module (ADR 0006).
  `module-check` fails on a path, import or build dependency that reaches into another module.
- Each module that ships MUST have its own version, changelog, release tag (`<module>-vX.Y.Z`, such as
  `earful-v0.1.0`) and release workflow.
- Each module MUST build and test on its own, from its own folder.

**Documents.** The repo root and each module MUST have these files:

- **`README.md`**, for anyone who uses it, person or agent. It SHOULD let a reader discover what it is, start using
  it quickly, then go deeper: what it is and what it is for, a quick start, everyday use, then configuration and
  details. It MUST NOT contain anything about developing it.
- **`CONTRIBUTING.md`**, for anyone who changes it, person or agent: dependencies, setup, tooling and commands,
  conventions, tests, how changes are planned (ADR 0001) and how releases work. Context that matters only for one
  module goes in that module's file.
- **`AGENTS.md`**, short: it points to `README.md` and `CONTRIBUTING.md`, says where the ADRs and OpenSpec are and
  how to find the records that apply, and holds only what is specific to agents. Rules for everyone MUST go in
  `CONTRIBUTING.md`, not here.
- **`CLAUDE.md`**, one line, `@AGENTS.md`, so Claude Code reads the same file as every other agent. It MUST NOT
  hold anything else.

The root documents SHOULD cover the repo as a whole (what the modules are, how they fit, shared tooling) and link
to the modules for the rest. Module documents SHOULD cover only their module and link to the root for shared rules.

**Shared records.** ADRs (`docs/adrs/`) and OpenSpec (`openspec/`) MUST exist only at the root, for all modules;
scopes and spec folders say which module a record belongs to (ADR 0000, ADR 0001). Cross-module docs such as
`docs/architecture.md` stay in `docs/`.

**Who approves.**

- The owner MUST be the code owner of exactly these, and of nothing else: what gallery installs get; the GitHub
  settings files, workflows included, and the code owner file itself; every module's cargo-vet records and the
  check that enforces them and reads their approvers from the code owner file; the settings of the dependency and
  secret checks, the secret scan's ignore file included, and of the git hooks; the settings that decide which
  registry JavaScript packages come from and which may run install scripts; and the Cargo settings shared by every
  module, which force the bundled crypto build. A path on this list MAY be one that does not exist yet: owning it
  gates its creation.
- There MUST NOT be a default code owner: a path the list above does not name has none.
- Releases MUST be approved by the owner in the release environment, not through code owners, so that a tag alone
  cannot publish.
- Code owners MUST be listed only in the one file GitHub reads, not per module.
- The `main` branch MUST require a pull request and passing checks, and the code owner's approval where a path has
  one. GitHub MAY require no other approval.
- Every pull request MUST get an independent agent review before it merges, as a required step of the
  coordinator's process rather than a GitHub rule: an agent that did not write the change reads it against the
  ADRs that apply, and the pull request merges only when that review has no open findings.
- Where an Accepted record asks for a code owner's review of a change, that means: the owner's approval for a path
  listed above, and this independent agent review for every other path. In particular, ADR 0002's "a change to the
  tool's settings, which code owners review" is the owner for the dependency and secret checks and the hooks, and
  the agent review for the other tools' settings (linters, formatters, the custom checks); ADR 0005's "require
  review (including code owners)" is the code owner's approval on the owner's paths and the agent review elsewhere.

`docs-check` (ADR 0002) enforces the documents, that no module has its own code owner file and that there is no
default owner; review keeps the owner's list to what is above.

## Consequences

- One pull request can change the protocol, the service and the mod together, checked by one `just check`.
- An agent finds every module with `ls modules`, and usage in README and how to work in CONTRIBUTING wherever it
  starts.
- Agent guidance cannot drift from contributor guidance, because there is only one copy.
- Moving a module out is a `git filter-repo` of its folder plus moving its ADRs and specs by scope; the new repo
  writes its own code owner file from the rule above, and only links to the root need rewriting.
- Release tooling must handle one tag pattern per module from the start.
- Some text is split between root and module documents, and the split must be kept clean.
- Most pull requests merge on the checks and an agent review; the owner sees only the gallery, workflows, the
  security tools', install and build settings, supply-chain records and their check, and releases. A change to ADRs,
  specs, lock files or the rest of the code merges without them, so the checks and the agent review carry more
  weight. GitHub does not enforce the agent review: if the coordinator skips it, nothing stops the merge.
- The workflows are owned, but they run recipes and scripts that are not, so an agent-reviewed change can change
  what a workflow does, release workflows included. The release environment still holds every publish for the
  owner, but the owner approves a deployment, not the diff behind it.
- GitHub does not count a pull request author's own review, so pull requests are opened by the agent account, not
  with the owner's token; otherwise the owner could not approve a change to their own paths.
- Until the agent account exists and the settings are applied, nothing changes in practice.

## Links

- AGENTS.md: https://agents.md
- GitHub, about code owners: https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners
- ADR 0000, ADR 0001, ADR 0002, ADR 0003, ADR 0004, ADR 0005, ADR 0006, ADR 0016, ADR 0020, `docs/architecture.md`
  §6–7, `openspec/changes/narrow-code-owners/`.
