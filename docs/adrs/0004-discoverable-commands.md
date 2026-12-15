# 0004. Make every command discoverable by people and agents

- Status: Accepted
- Date: 2026-12-14
- Authors: @dafrick
- Scope: `**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `just-check`, `cli-check`, review

## Summary

In the context of a repo and a CLI that agents use as much as people do, facing agents that guess command names,
miss checks and get stuck on prompts, we decided that every repo task is a described `just` recipe named
noun-then-verb, and that the `earful` CLI follows clig.dev with the AXI principles on top, checked by our own
general CLI checker, and not scattered scripts nor one young agent-CLI standard, to achieve commands an agent finds
and runs right the first time, accepting a checker to build and maintain.

## Context

Agents learn a repo by listing what is there and trying the obvious. They try `just --list`, `--help` and names
they have seen in other projects; they cannot answer an interactive prompt; they read output, so it must be
parseable and short. ADR 0002 makes checks the main way rules are enforced, which only helps when the checks are
easy to find and run. The `earful` CLI is also a surface for clients (ADR 0009), including agents and scripts.

There is no settled standard for agent-friendly CLIs. As of December 2026:

- **clig.dev**, the Command Line Interface Guidelines: one long page, stable since 2020 and widely known. Written
  for people, but it already asks for most of what agents need (no prompts without a terminal, data on stdout,
  `--json`, examples in help, errors that say what to do). It is advice, not graded rules.
- **AXI** (axi.md): ten principles for agent-ergonomic CLIs, March 2026, with about 2,400 GitHub stars and over a
  hundred tools that follow it. It adds what clig.dev lacks: token-efficient output in TOON, small default fields,
  truncation, counts, explicit empty states and next-step hints. One author, no version, no graded rules.
- **anc.dev** (eight graded principles, a Rust linter), the **CLI Agent Spec** (168 requirements) and
  **OpenCLI** (a description format): little adoption or still changing fast.

No checker is mature. clig.dev has none of its own; community ones (cliqa, clilint) have a handful of stars and
stalled within months. AXI's community checker, axi-axi, was written in a day and partly only warns, which ADR 0002
does not allow.

clig.dev and AXI mostly agree or complement each other. They conflict on two points: where errors go (clig.dev:
stderr; AXI: structured, on stdout) and what a bare command does (clig.dev: short help; AXI: live data).

## Options considered

1. **Scripts and README instructions**: no rules, but every agent has to read and guess.
2. **Adopt one agent-CLI standard and its checker** (anc.dev or the CLI Agent Spec): a ready checker, but young,
   little used, and we would follow whatever it changes.
3. **clig.dev alone**: stable, but misses token cost, truncation and other agent needs, and has no checker.
4. **clig.dev as the base, AXI on top, conflicts settled here, our own checker**: concrete rules we control,
   built on the two guides people know; a checker to write.

## Decision

**Repo commands.** Every task anyone runs in the repo MUST be a recipe in the root `justfile`. Modules keep their
own recipes in `modules/earful/justfile` and `modules/herdr-voice/justfile`, included by the root.

- `just` with no recipe and `just help` MUST both print every recipe with its group and one-line description (`just
  --list`). Each recipe MUST have a doc comment; `just-check` fails on one without.
- Names MUST be noun then verb, joined by hyphens, with singular nouns, such as `adr-new` or
  `schema-check`. A small set of standard names MAY stay short because agents try
  them first: `help`, `check`, `test`, `fmt`.
- Every check MUST be a recipe ending in `-check` in the `check` group; `just check` runs them all, in a fixed
  order, and names the one that failed.
- Recipes MUST NOT prompt. Recipes that change things outside the working tree (releases, uploads) MUST need an
  explicit flag and SHOULD offer a dry run.

**The `earful` CLI** SHOULD follow clig.dev and the AXI principles. Where they conflict, and for what must hold
for agents, these rules apply:

- **No prompts.** It MUST NOT prompt, in a terminal or not.
- **Output.** In a terminal it MUST print readable text; otherwise TOON. `--json` MUST print JSON matching the
  schema (ADR 0009) wherever the output goes; it is the stable contract for scripts. Data MUST go to stdout.
- **Errors.** A failure MUST exit non-zero, print a structured error (what failed, what to do) on stdout in the
  selected format, and print a one-line message on stderr.
- **Exit codes.** 0 for success, 1 for an error, 2 for a usage error, including any unknown flag or argument.
  Every other code MUST be documented in `--help` and the README.
- **Bare command.** `earful` with no arguments MUST show a home view: service status and a few next commands.
- **Lists.** List output MUST show a few fields per item by default, MUST truncate long text with its size and a
  way to see all of it, MUST include totals, and MUST say explicitly when it is empty.
- **Next steps.** Text and TOON output SHOULD end with suggested next commands; `--json` output MUST NOT carry
  them.
- **Help.** Every subcommand MUST have a short `--help` with at least one example.
- **Changes.** Commands that change state MUST be safe to repeat; those that download or write files MUST offer
  `--dry-run`.
- **Color.** Color and animation MUST appear only in a terminal and MUST respect `NO_COLOR`.

**Our own checker.** `cli-check` MUST run `clerical`, our CLI checker, against the built binary. The checker
MUST be general, so it can move to its own repo later:

- It is its own crate with its own README and licence, and it MUST NOT depend on Earful or on this repo's code.
- A rule MAY be turned off only with a reason. Every rule left on blocks, so the checker never only warns
  (ADR 0002).
- Its own CLI MUST pass its own checks.

Judgment calls, such as how clear help and errors are, are checked in review.

**Discovery.** `AGENTS.md` MUST tell agents to run `just help` first and `just adr-list <path>` before changing a
file.

## Consequences

- An agent can find every task and every check from one command, and `earful` output costs few tokens and parses
  cleanly.
- New recipes need a doc comment and a name that fits; `just-check` enforces both.
- We maintain a CLI checker. Keeping it general costs a little more now, and lets us spin it out or swap in a
  mature checker later without changing the rules.
- TOON adds a young dependency or a small encoder of our own; either goes through the ADR 0005 review.
- We follow two guides that can change; the rules above are ours, so a change upstream matters only when we decide
  it does.
- Human users get the same benefits: examples in help, clear errors, no surprise prompts.

## Links

- Command Line Interface Guidelines: https://clig.dev
- AXI: https://axi.md, https://github.com/kunchenguid/axi
- TOON: https://toonformat.dev
- Not adopted: https://anc.dev, https://github.com/cli-agent-spec/cli-agent-spec,
  https://github.com/CodyEngel/axi-axi
- just, recipe groups and the default recipe: https://just.systems/man/en/
- ADR 0002, ADR 0003, ADR 0005, ADR 0009, `openspec/changes/add-repo-foundation/` (design 2d).
