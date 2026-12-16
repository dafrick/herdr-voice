# AGENTS.md

- What this is and how to use it: [README.md](README.md).
- How to work here (layout, changes, commands, conventions): [CONTRIBUTING.md](CONTRIBUTING.md). It applies to
  agents as much as to people.
- Commands: run `just help` first. Run `just check` and see it pass before every push (the pre-push hook enforces it);
  never push to find out whether CI passes.
- Decisions: before changing a file, run `just adr-list <path>` and read the summaries of the records that apply
  ([`docs/adrs/`](docs/adrs/)). Read the rest of a record only when you need it.
- Planned work: [`openspec/changes/`](openspec/changes/); current behaviour: [`openspec/specs/`](openspec/specs/).
- Modules: every folder in `modules/` is one (`ls modules`). Each has its own README, CONTRIBUTING and AGENTS.md;
  read them when you work there.
- UX sketches (temporary): until every user journey is a test (ADR 0018), the boards on the design canvas
  (https://claude.ai/artifact/X3L7o5sPmwzsWkQxoCNP4j, journeys pages J1–J7 and the UI mocks) are the reference
  for journeys not yet written. When you write a journey as a test, compare its generated storyboard with the
  board, raise any difference, and then remove the board. Remove this item when no boards are left. The canvas
  is private; ask the owner for access.
