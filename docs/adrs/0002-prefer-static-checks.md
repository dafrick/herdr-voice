# 0002. Enforce mechanical rules with blocking checks and judgment calls with review

- Status: Accepted
- Date: 2026-12-14
- Authors: @dafrick
- Scope: `**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `lint-check`, `suppress-check`, review

## Summary

In the context of a repo where agents write much of the code and docs, facing written rules that are forgotten
or applied unevenly, we decided to enforce every mechanical rule with the strongest deterministic check that works
(type system, then linter or formatter, then script or test), blocking in pre-commit and CI, and to leave
judgment calls to review, and not to rely on memory nor script judgment calls, to achieve fast, repeatable
feedback, accepting checks to write and maintain.

## Context

Rules live in `CONTRIBUTING.md`, ADRs, specs and `AGENTS.md`. A rule that is only written down holds as long as
everyone remembers it. Agents follow rules they are given, but miss some and can be wrong with confidence.

Rules come in two kinds. **Mechanical rules** can be checked reliably by a program: formatting, lint, protocol
types matching the schema, every ADR having a summary, no secrets in the code. **Judgment calls** depend on
context: whether text is plain, whether a design fits the ADRs, whether a change needs a record. A script that
tries to judge the second kind is wrong often enough that people learn to ignore it.

Checks also differ in strength. A type error cannot be merged at all; a lint can be suppressed; a script only
sees what its author thought of. Warnings that do not block are ignored once there are a few of them.

## Options considered

1. **Written rules and review only**: no tooling, but slow, and misses grow with the number of changes.
2. **Review for every rule, by people or language models**: covers judgment calls too, but slow, costly and not
   repeatable; a bad fit for mechanical rules.
3. **Scripts for every rule, including judgment calls**: fast, but heuristic scripts give false alarms and
   teach people to ignore checks.
4. **The strongest deterministic check for mechanical rules, review for judgment calls**: fast and repeatable
   where it can be, human or agent judgment where it must be; needs some custom checks.

## Decision

**Two kinds of rules.**

- A mechanical rule MUST be enforced by a deterministic check that blocks the change.
- A judgment call MUST NOT be enforced by a script. It is checked in review, by a person or an agent, and review
  findings are resolved before merge like any review comment.
- Every review, of an OpenSpec change or of a pull request, MUST check the change against the Accepted ADRs whose
  scope covers the changed files (`just adr-list <path>`), in addition to its usual review.
- Every review finding MUST cite the rule it relies on: an ADR number, a spec requirement or a section of
  `CONTRIBUTING.md`. A finding that relies on no written rule MUST say so, and is either a bug with the case that
  fails or a proposal to write the rule down.
- When a rule is written, its author decides which kind it is. A rule that cannot be checked is written as
  clearly as possible so reviewers can apply it.

**Strongest mechanism first.** A mechanical rule MUST be enforced by the first of these that can express it:

1. **The type system or compiler**: make the wrong thing impossible to write (types generated from the schema,
   `#![forbid(unsafe_code)]`, private constructors).
2. **A linter or formatter**: a setting or rule of an existing tool (rustfmt, clippy, the herdr-app checker,
   cargo-deny, gitleaks, `openspec validate`).
3. **A custom script or test**: only when no tool can express the rule.

**Checked from the start.** The check MUST be added in the same change that introduces the rule. It runs as a
pre-commit hook, in CI, or both.

**Checks block.** A check MUST fail or pass; checks MUST NOT only warn. A warning that matters is turned into an
error; one that does not is turned off.

**Explicit exceptions.** An exception to a mechanical rule MUST be an inline suppression next to the code it
covers, with a reason, so it is visible in the diff and reviewed with it (for example
`#[expect(clippy::too_many_lines, reason = "generated match over every method")]`). Turning a rule off for a whole
file or the repo is a change to the tool's settings, which code owners review (ADR 0003). `suppress-check` fails
on a suppression without a reason.

**Same command everywhere.** Every check MUST run in CI, with the same command that runs it locally (ADR 0004). A
failing check MUST name the file and the rule. Fast checks (formatting, secrets, ADRs, documents) SHOULD also run
as pre-commit hooks; slow ones (tests, full lint) MAY run only in CI and before a push.

**Records say how.** Each ADR names its checks, and `review` for its judgment calls, on its **Enforced by** line
(ADR 0000).

## Consequences

- Most mistakes are caught in seconds, before review, and agents can fix them on their own.
- Reviewers spend their time on judgment calls, not on formatting, and their findings point at a rule that can
  be read, disputed or changed.
- Every exception is written next to the code with its reason, so exceptions can be found and questioned.
- The full check grows; pre-commit must stay fast enough that nobody turns it off.
- Each custom check is code to maintain; preferring types and existing tools keeps their number small.
- Some rules stay unchecked by programs; we accept that rather than block on an unreliable check.

## Links

- ADR 0000 (Enforced by), ADR 0003 (code owners, document checks), ADR 0004 (commands), ADR 0005 (security
  checks), `openspec/changes/add-repo-foundation/`.
- clippy `allow_attributes_without_reason`: https://rust-lang.github.io/rust-clippy/master/#allow_attributes_without_reason
