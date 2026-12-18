# Proposal

## Why

The journey storyboards are committed: 459 files and 28 MB under `modules/herdr-voice/docs/journeys/`, rewritten
by every change of the look and kept in the history for good. `journey-check` runs all 62 paths on every push,
locally and in CI, to compare their pictures with the committed ones: about 25 minutes locally and 22 of the CI
check job's 26 minutes, even for a change to a doc. The owner decided that storyboards become CI artifacts (ADR
0021, which supersedes ADR 0018).

## What Changes

- **Nothing generated is committed** except the README demo GIF. Storyboards go to `.dev/journeys/storyboards/`;
  the committed ones are deleted in one commit, with `.gitignore` lines and a rule that refuses them.
- **Journeys pass or fail as tests.** `journey-check` stops comparing pictures with committed ones. It still fails
  on a failing journey, on shared steps that differ between paths, and on a stale demo GIF.
- **Selection:** a short list of paths (docs, specs, other tools and tests) runs no journeys; a journey file alone
  runs itself; Earful code alone runs thirteen `@smoke` paths that a check keeps covering every protocol call the mod
  makes; everything else, unknown files included, and Earful's protocol and test mode run every journey. One selector serves `just check` and CI.
- **Local stamp:** `just check` skips journeys that already passed with the same inputs.
- **CI:** a pull request run uploads its storyboards as an artifact and links it from the job summary. A nightly
  run on main, when main moved, runs every journey and publishes them on GitHub Pages. Each release workflow
  runs every journey at the tag before it publishes.
- **Docs:** CONTRIBUTING, the journey READMEs, the mod's CONTRIBUTING, `docs/architecture.md`, AGENTS.md's
  design-canvas item, and the open changes that say "regenerate its storyboard".

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `repo/repo-foundation`: "Executable user journeys" no longer checks committed storyboards; new requirements
  for selection, its fail-safe, the local stamp, pull request storyboards and main's reference.
- `repo/readme-demo`: the demo GIF stays committed and checked, without committed frames, when its journey runs.

## Impact

- Changed: `scripts/journeys/` (selector, output, `run.ts`, reporter), the journey files (`@smoke` tags),
  `.github/workflows/ci.yml`, the two release workflows (a journeys job), Earful's test mode (a log of methods
  and topics per connection), `scripts/check/actions.ts`, `.gitignore`, `justfile`, docs.
- New: `scripts/journeys/select.ts`, `.github/workflows/journeys.yml`.
- Deleted: `modules/herdr-voice/docs/journeys/` and `scripts/journeys/sample/docs/journeys/`. The coordinator
  rewrites the history after the implementation merges.
- The owner turns on GitHub Pages and limits its environment to `main`.
- One implementation pull request. The archive waits for `add-repo-foundation` to be archived, since this change
  modifies its "Executable user journeys" requirement.
