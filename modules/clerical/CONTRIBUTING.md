# Contributing to clerical

This guide is for anyone who changes clerical, person or agent. The rules for the whole repo (how a change is
made, commands, conventions) are in the [root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only
clerical needs.

## Where things are

| Path | What it holds |
|---|---|
| `Cargo.toml`, `Cargo.lock` | A standalone crate, not part of the Earful workspace. |
| `src/main.rs` | The `clerical` binary. A placeholder for now. |

## Commands

clerical's recipes live in `justfile` here and are imported by the root `justfile`. Run `just` from the repo
root: in this folder `just` finds only this file. `just clerical-build` builds it and `just clerical-test` runs
its tests; both also work from this folder.

## Rules

- clerical MUST NOT depend on Earful or any other code in this repo, so it can move to its own repo (ADR 0004).
- Every rule has an ID, a source link and a passing and a failing fixture CLI in its tests (design 2d).
- Rules left on block; there are no warnings (ADR 0002).
- clerical's own CLI passes its own checks.
