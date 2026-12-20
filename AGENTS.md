# AGENTS.md

- What this is and how to use it: [README.md](README.md).
- How to work here (changes, releases, commands, conventions): [CONTRIBUTING.md](CONTRIBUTING.md). It applies to
  agents as much as to people.
- Writing or changing docs: follow "Writing docs" in [CONTRIBUTING.md](CONTRIBUTING.md#writing-docs).
- Commands: run `just help` first. Before every push the hook runs `just quick-check`, the checks your change can
  affect; see it pass and never skip it. `just check` runs everything, as CI does. Never push to find out whether
  CI passes.
- Merging: rebase a pull request only when `just rebase-verify <pr>` says so, and merge nothing while a `main-red`
  issue is open ("Merging" in CONTRIBUTING).
- Decisions: before changing a file, run `just adr-list <path>` and read the summaries of the records that apply
  ([`docs/adrs/`](docs/adrs/)). Read the rest of a record only when you need it.
- Finishing a change: tick its tasks in the pull requests that do them, except the last: a pull request of its own
  ticks that one and runs `openspec archive <change> --yes`, since `just check` fails on a change whose tasks are all
  ticked (see "How a change is made" in CONTRIBUTING).
- Commits and pull requests: no AI attribution lines (no `Co-Authored-By` for an agent, no "Generated with"
  footer, no session links). `.claude/settings.json` turns Claude Code's off; other tools, leave them out by hand.
- Planned work: [`openspec/changes/`](openspec/changes/); current behaviour: [`openspec/specs/`](openspec/specs/).
- Modules: every folder in `modules/` is one (`ls modules`). Each has its own README, CONTRIBUTING and AGENTS.md;
  read them when you work there.
- UX sketches (temporary): until every user journey is a test (ADR 0021), the boards on the design canvas
  (https://claude.ai/artifact/X3L7o5sPmwzsWkQxoCNP4j, journeys pages J1–J7 and the UI mocks) are the reference
  for journeys not yet written. When you write a journey as a test, compare its storyboard (from `just
  journey-run`, or the pull request's `storyboards` artifact) with the board, raise any difference, and then
  remove the board. Remove this item when no boards are left. The canvas is private; ask the owner for access.
