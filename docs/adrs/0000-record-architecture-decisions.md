# 0000. Record architecture decisions as ADRs

- Status: Accepted
- Date: 2026-12-15
- Authors: @dafrick
- Scope: `**`
- Change: add-repo-foundation
- Supersedes: none
- Overrides: none
- Enforced by: `adr-check`, review

## Summary

In the context of a project with a service and several UIs that will split into separate repos, facing decisions
that are easy to forget, re-argue or contradict, we decided to record each high-level architecture decision as a
numbered file in the repo that starts with its status and a one-sentence summary, and not in design documents, chat
or a hand-kept index, to achieve one place where people and agents learn what was decided by reading only the top
of each file, accepting the cost of a record for each decision that reaches beyond one change.

## Context

herdr-voice holds two pieces, the Earful service and the herdr-voice mod, and more UIs are planned. Many choices
(how clients reach the service, how releases work, what may be typed into a terminal) shape everything after
them. Until now they lived in a table in `docs/architecture.md` and in OpenSpec design files, mixed with other
text, with no record of when they were made or what replaced them. Much of the work here is done by agents, which
should be able to find the decisions that apply to a file without reading every record, and should be able to tell
a hard rule from a preference.

## Options considered

1. **Decisions table in `docs/architecture.md` only**: short and easy to scan, but no room for context or
   alternatives, and no history when a decision changes.
2. **Decisions inside each OpenSpec `design.md`**: close to the work, but scattered across changes and archived
   with them; cross-cutting decisions have no home.
3. **One file per decision (ADRs) in the repo**: a well-known format, reviewable in pull requests, keeps
   history through superseding; costs a little writing.
4. **A wiki or external tool**: easy to edit, but drifts from the code and is not reviewed with it.

For finding records, we also looked at:

5. **A hand-kept index (`README.md`)**: easy to read, but one more thing to keep in step, and it repeats what the
   files already say.
6. **Status in the file name** (`0006-superseded-…`): `ls` alone shows what is current, but the name changes when
   the status does, which breaks every link to it, including links in commits, issues and pull requests that no
   check can fix.

## Decision

ADRs MUST be kept in `docs/adrs/`, one file per decision. Anyone, person or agent, MAY propose one.

**What gets an ADR.** Only high-level architecture decisions that reach beyond a single OpenSpec change. A
decision qualifies when at least one of these holds:

- it shapes several changes, or every future UI or client;
- it sets a contract others build on (the protocol, the install layout, the release pieces);
- it is a cross-cutting rule (security, what may be typed or sent);
- it would be expensive to reverse (language, process model, repo structure).

Decisions inside one change (how the mic is placed in a layout, what a pause means, how a queue is ordered, which
key is the default) SHOULD be recorded in that change's `design.md` and its specs, and nowhere else. When in doubt,
start in `design.md`; promote it to an ADR when a second change depends on it.

**What stays out of an ADR.** A record states the decision and the rules that follow from it, at the level where
they still hold when the implementation changes. It MUST NOT carry what belongs in OpenSpec:

- test plans and lists of cases to cover (they are scenarios in a spec, or tasks);
- values that will be tuned: timeouts, sizes, thresholds, counts, defaults;
- file paths, command names, flags, field and error names, UI wording, unless that exact name is itself the
  contract the record decides;
- step-by-step procedures and tool configuration;
- anything already stated in a spec, which it links to instead.

A short example MAY illustrate a rule if it is marked as one ("for example …"). Before adding a detail, ask: would
the decision change if this detail changed? If not, it goes in the change's `design.md`, spec or tasks. Review
checks this; when a record and a spec say the same thing, the record is cut, not the spec.

**Format.** `template.md` is the source of truth for the format; this record explains it, and the check enforces
it. Every ADR MUST have, in this order:

1. The title: `# NNNN. <Decision as a short phrase>`.
2. The fact lines:
   - **Status**: see below.
   - **Date**: when it was proposed.
   - **Authors**: the GitHub handles of the people who made the decision. Authors MUST be people, never an
     agent, even when an agent wrote the text: people own the decisions.
   - **Scope**: the paths it applies to, see below.
   - **Change**: the OpenSpec change that brought it, or `none`.
   - **Supersedes**: links to the records it replaces, or `none`.
   - **Overrides**: links to broader records it overrides, or `none`; see Precedence.
   - **Enforced by**: how it is enforced: the checks by name, and `review` for the parts that are judgment calls
     (ADR 0002).
3. **Summary**: one sentence in the "Y-statement" form: *In the context of …, facing …, we decided … and not …, to
   achieve …, accepting ….*
4. The classic ADR sections: **Context**, **Options considered**, **Decision**, **Consequences**, **Links**.

The top of the file, down to the end of the summary, is enough to know what a record decides, whether it still
holds, whether it matters for the work at hand and how it is enforced. Readers, people and agents alike, read that
much first and the rest only when they need it.

**Rule words.** Rules in the Decision section use the keywords of RFC 2119, in capitals, so it is clear how strong
each one is:

- **MUST** / **MUST NOT**: no exceptions without a new record, or an inline suppression where ADR 0002 allows one.
- **SHOULD** / **SHOULD NOT**: the default; a change that departs from it says why.
- **MAY**: allowed, not required.

Rules SHOULD be written so they can be checked. Each MUST rule is covered by a check or by review, as the
**Enforced by** line says.

**Language.** Plain words, short sentences, no jargon and no filler. Usually one to two pages.

**One decision per record.** Big topics get several records that link to each other.

**Status.** One of:

| Status | Meaning |
|---|---|
| Proposed | Under discussion in an open pull request. |
| Accepted | Agreed; in force. |
| Rejected | Considered and turned down; kept so the question is not raised again without new facts. |
| Superseded by NNNN | Replaced by a newer record, which lists it under Supersedes. |
| Deprecated | No longer relevant (the thing it decided about is gone), and nothing replaces it. |

A Proposed record MUST NOT be merged. The check fails on any Proposed record, so a pull request that adds one stays
blocked until the record is changed to Accepted or Rejected.

**Changing a decision.** Accepted records MUST NOT be rewritten. A new record explains the change and lists the old
one under Supersedes; the old record only gets its status line updated. Typos, broken links and paths after a move
MAY be fixed at any time.

**Scope.** Each record names the paths it applies to, as globs from the repo root, comma-separated: `**` for the
whole repo, `modules/earful/**` for Earful, `modules/herdr-voice/**` for the mod. Anyone changing a file can list the records that
cover it.

**Precedence.** All records whose scope covers a file apply at once. A record with a narrower scope wins over a
broader one only if it lists the broader record under **Overrides** and says why in its Decision. Without that,
two records that disagree are a mistake, and one of them must be changed.

**No index.** There is no hand-kept list of ADRs. The folder is the index: file names give number and title, and
the top of each file gives the facts and the summary. The tool below prints the list from the files whenever it is
needed.

**Tooling.** ADRs are supported by a command-line tool. Its exact commands are not part of this decision; they
are set in `add-repo-foundation` and listed by the repo's command help (ADR 0004). The tool MUST at least:

- **create** a record from `template.md` with the next free number, today's date and status Proposed (today:
  `just adr-new "Add a Unix socket transport"`);
- **list** the records with number, status and title, optionally only those whose scope covers a given path, and
  with more detail, including the summary, on request (today: `just adr-list [path] [--verbose]`);
- **check** every record, as part of the repo's full check, so CI runs it on every pull request (today:
  `just adr-check`).

The check MUST enforce the format, statuses, scopes, precedence and links set out above; the exact cases are in
the `repo-foundation` spec.

**Links, not copies.** `docs/architecture.md` and OpenSpec `design.md` files SHOULD link to the ADRs they rely on
instead of restating them. A change that makes an architecture decision MUST add or supersede an ADR in the same
pull request.

## Consequences

- Anyone can read why the service and UIs look the way they do, and see what changed and when.
- An agent can list the records that cover a file before changing it, read only their summaries, and see from the
  rule words which rules are hard.
- Conflicts between records are settled in the records themselves, not by whoever reads them.
- Reviews of a change include its decisions, so they are argued once, in the open.
- Writing a record adds a little time to changes that make real decisions; choices inside one change stay in
  that change's `design.md`, so the ADR list stays short and every entry matters.
- Renaming the commands does not make this record wrong.
- `ls` alone does not show which records are still in force; the list command does, and `AGENTS.md` points to it.
- The check is one more script to maintain.

## Links

- Michael Nygard, "Documenting Architecture Decisions" (2011), the classic ADR format.
- Olaf Zimmermann, "Y-Statements" (2012), the one-sentence summary form.
- RFC 2119 and RFC 8174 (BCP 14), the rule words.
- ADR 0001 (OpenSpec), ADR 0002 (checks), ADR 0003 (repo documents), ADR 0004 (commands).
- `template.md`, `openspec/changes/add-repo-foundation/`.
