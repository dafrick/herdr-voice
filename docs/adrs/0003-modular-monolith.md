# 0003. Keep one repo as a modular monolith

- Status: Superseded by [0026](0026-modular-monolith.md)
- Date: 2026-12-14
- Authors: @dafrick
- Scope: `**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `docs-check`, `module-check`, review

## Summary

In the context of a service, its first UI and our own tools being designed together, facing slow cross-repo
changes now and a split later, we decided to keep one repo in which every folder in `modules/` is a module with
its own version, releases, documents and code owners, using another module only through its published interface,
and not one repo per module nor one undivided codebase, to achieve fast changes across modules that stay easy to
split, accepting the discipline of keeping module boundaries clean.

## Context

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

## Options considered

1. **One repo per module from the start**: clear ownership, but every protocol change becomes pull requests in
   several repos that must land in step.
2. **One repo, one version, no module rules**: simplest, but ties Earful releases to mod releases and makes a
   later split a rewrite.
3. **A modular monolith, modules marked by a marker file**: works anywhere in the tree, but a missing file goes
   unnoticed.
4. **A modular monolith, every folder in `modules/` a module**: one rule anyone can see with `ls modules`; paths
   get one level longer.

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
- **`CODEOWNERS`** in each module, with paths relative to the module, naming who owns it and the paths in it that
  need extra care.

The root documents SHOULD cover the repo as a whole (what the modules are, how they fit, shared tooling) and link
to the modules for the rest. Module documents SHOULD cover only their module and link to the root for shared rules.

**Shared records.** ADRs (`docs/adrs/`) and OpenSpec (`openspec/`) MUST exist only at the root, for all modules;
scopes and spec folders say which module a record belongs to (ADR 0000, ADR 0001). Cross-module docs such as
`docs/architecture.md` stay in `docs/`.

**Code owners.** GitHub reads only one CODEOWNERS file, so the module sections of `.github/CODEOWNERS` MUST be
generated from the module files; the rest covers the shared paths that need extra care. Branch protection MUST
require a code owner's review.

`docs-check` (ADR 0002) enforces these documents and the generated CODEOWNERS.

## Consequences

- One pull request can change the protocol, the service and the mod together, checked by one `just check`.
- An agent finds every module with `ls modules`, and usage in README and how to work in CONTRIBUTING wherever it
  starts.
- Agent guidance cannot drift from contributor guidance, because there is only one copy.
- Moving a module out is a `git filter-repo` of its folder plus moving its ADRs and specs by scope; its documents
  and code owners are already there, and only links to the root need rewriting.
- Release tooling must handle one tag pattern per module from the start.
- Some text is split between root and module documents, and the split must be kept clean.

## Links

- AGENTS.md: https://agents.md
- GitHub, CODEOWNERS file location: https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners
- ADR 0000, ADR 0001, ADR 0002, ADR 0004, ADR 0006, ADR 0016, `docs/architecture.md` §6–7.
