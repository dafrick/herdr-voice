# 0001. Plan and record every change with OpenSpec

- Status: Accepted
- Date: 2026-12-14
- Authors: @dafrick
- Scope: `**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `spec-check`, review

## Summary

In the context of a project built largely by agents working from written plans, facing behaviour that is easy to
lose between chat, issues and code, we decided to describe every behaviour change as an OpenSpec change (proposal,
design, spec changes, tasks) and keep the current behaviour in OpenSpec specs, and not to plan in issues or chat
nor write specs after the code, to achieve one agreed description that people and agents review before work starts,
accepting the work of writing specs for each change.

## Context

Most of the work here is planned and done with coding agents. An agent works best from a short, precise
description of what to build and how to tell it is done. People need to agree on that description before the
work starts, and later need to know what the software is meant to do, not only what it does. Several changes are
planned at once (dictation, pause, cleanup, history, sending), and they touch the same parts.

## Options considered

1. **Issues and pull request descriptions**: familiar, but scattered, not versioned with the code, and they say
   what changed, not how the whole behaves now.
2. **Free-form design documents**: flexible, but no common shape and no check that they agree with each other.
3. **OpenSpec**: a fixed shape for each change (why, what, how, tasks) and for specs (requirements with
   scenarios), a validator, and an archive step that folds a finished change into the specs; one more tool to
   learn.

## Decision

OpenSpec MUST be used for planning changes, kept in `openspec/` at the repo root for all modules. It MUST be the
only planning or agent methodology package in the repo: no Spec Kit, BMAD or similar alongside it.

- `openspec/specs/` describes how the software behaves now. It is the source of truth for behaviour.
- Specs MUST be grouped by module, one folder per module in `modules/` (ADR 0003):
  `openspec/specs/<module>/<capability>/` (for example `earful/dictation-session`, `herdr-voice/herdr-app-ui`), and
  `openspec/specs/repo/<capability>/` for what spans the whole repo (tooling, CI, releases). A capability belongs to the module whose behaviour it describes; behaviour
  that crosses modules is split into one capability per module. Spec changes in a change folder use the same paths.
- The context in `openspec/config.yaml` MUST hold only what applies to the whole repo. Context that only one module
  needs MUST go in that module's documents (ADR 0003).
- Every change that alters behaviour, an interface or the repo's rules MUST start as a folder in
  `openspec/changes/` with `proposal.md` (why and what), `design.md` (how, and the decisions inside the change),
  spec changes (added, modified and removed requirements, each with scenarios) and `tasks.md`.
- The change MUST be reviewed before work starts, like any review against the records that apply (ADR 0002); its
  pull request carries the code and ticks the tasks.
- When the change ships, it MUST be archived: its spec changes are folded into `openspec/specs/`.
- `openspec validate` MUST pass as part of the full check (`spec-check`), which also fails on a capability that is
  not under a module folder or `repo/`.
- Small fixes that change no behaviour (typos, refactoring, dependency bumps) MAY skip the change folder.
- Decisions that reach beyond one change MUST become ADRs (ADR 0000); `design.md` SHOULD link to them instead of
  repeating them.

## Consequences

- Each change has an agreed, checkable description before any code is written, and agents can work from it.
- The specs always say what the software is meant to do; tests can follow their scenarios.
- Writing proposal, design and specs adds work up front, worth it for features, too much for tiny fixes, which
  is why those are exempt.
- Changes planned in parallel can conflict in the same spec; whoever archives second resolves it.
- Grouping by module shows at a glance what each module does, and a module that moves to its own repo takes its
  spec folder with it.
- Splitting cross-module behaviour means a feature such as history has an Earful spec and a herdr-voice spec.

## Links

- OpenSpec: https://github.com/Fission-AI/OpenSpec
- ADR 0000, `openspec/config.yaml`, `openspec/changes/`.
