# Contributing to clerical

This guide is for anyone who changes clerical, person or agent. The rules for the whole repo (how a change is
made, commands, conventions) are in the [root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only
clerical needs.

## Where things are

clerical is a standalone crate with its own `Cargo.lock` and an Apache-2.0 `LICENSE`, so it can move to its own
repo. `src/rules.rs` holds every rule; `tests/fixtures/fixture-cli` is a small bash CLI that follows every rule,
and `FIXTURE_FAULT=<fault>` breaks one. `just clerical-build` and `just clerical-test` also work from this folder;
`just cli-check` runs clerical against itself with [`clerical.toml`](clerical.toml).

## Adding a rule

1. Add a fault to `tests/fixtures/fixture-cli` that breaks only the new rule, and a test in `tests/rules.rs`
   that expects exactly that rule to fail. Run it; it fails.
2. Add the rule to `RULES` in `src/rules.rs`: an ID (`area.what`), a level, a source link (a clig.dev section,
   an AXI principle or ADR 0004), a one-sentence summary and its check. Run the tests; they pass, including
   `fixture_without_faults_passes_every_rule` and `clerical_passes_its_own_checks`.

## Rules

- clerical MUST NOT depend on Earful or any other code in this repo, so it can move to its own repo (ADR 0004).
- Every rule has an ID, a level, a source link and a passing and a failing fixture CLI in its tests (design 2d).
- Rules left on block; there are no warnings (ADR 0002).
- clerical's own CLI passes its own checks.
- Rules are entries in one registry, not plugins.
