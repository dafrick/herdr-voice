# Contributing to clerical

This guide is for anyone who changes clerical, person or agent. The rules for the whole repo (how a change is
made, commands, conventions) are in the [root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only
clerical needs.

## Where things are

| Path | What it holds |
|---|---|
| `Cargo.toml`, `Cargo.lock` | A standalone crate, not part of the Earful workspace. |
| `LICENSE` | Apache-2.0, the same as the repo, so the crate can move to its own repo. |
| `src/main.rs` | The CLI: argument parsing, the home view, `check` and `rules` output, exit codes. |
| `src/rules.rs` | Every rule: the `Rule` registry (`RULES`) and one check function each. |
| `src/run.rs` | Running the checked command: pipe or pseudo-terminal (through clerical itself in helper mode, which starts a session and takes the terminal), timeout, leftover processes. |
| `src/check.rs` | `check`: runs the rules that are on, then the teardown. |
| `src/config.rs` | The config file. |
| `src/output.rs` | Text, TOON and JSON output, structured errors, list fields and truncation. |
| `clerical.toml` | The config clerical checks itself with (`just cli-check`). |
| `tests/rules.rs` | Each rule against the fixture CLI: passing with no fault, failing with that rule's fault. |
| `tests/cli.rs` | clerical's own CLI: it passes its own checks; errors and exit codes. |
| `tests/fixtures/fixture-cli` | A small bash CLI that follows every rule; `FIXTURE_FAULT=<fault>` breaks one. |

## Commands

clerical's recipes live in `justfile` here and are imported by the root `justfile`. Run `just` from the repo
root: in this folder `just` finds only this file. `just clerical-build` builds it and `just clerical-test` runs
its tests; both also work from this folder. `just cli-check` (root) runs clerical against itself.

## Adding a rule

1. Add a fault to `tests/fixtures/fixture-cli` that breaks only the new rule, and a test in `tests/rules.rs`
   that expects exactly that rule to fail. Run it; it fails.
2. Add the rule to `RULES` in `src/rules.rs`: an ID (`area.what`), a level, a source link (a clig.dev section,
   an AXI principle or ADR 0004), a one-sentence summary and its check. Run the tests; they pass, including
   `fixture_without_faults_passes_every_rule` and `clerical_passes_its_own_checks`.
3. Add its row to the rule table in [README.md](README.md).

## Rules

- clerical MUST NOT depend on Earful or any other code in this repo, so it can move to its own repo (ADR 0004).
- Every rule has an ID, a level, a source link and a passing and a failing fixture CLI in its tests (design 2d).
- Rules left on block; there are no warnings (ADR 0002).
- clerical's own CLI passes its own checks.
- Rules are entries in one registry, not plugins.
