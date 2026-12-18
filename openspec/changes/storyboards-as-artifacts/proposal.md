# Proposal

## Why

The journey storyboards are committed (ADR 0018): 459 files and 28 MB under `modules/herdr-voice/docs/journeys/`,
rewritten by every change of the look and kept in the history for good. `journey-check` runs all 62 paths on every
push, locally and in CI, to compare their pictures with the committed ones: about 25 minutes locally and 22 of the
CI check job's 26 minutes, even for a change to a doc. The owner decided that storyboards become CI artifacts,
built only for changes that can affect them (ADR 0021, which supersedes ADR 0018).

## What Changes

- **Nothing generated is committed** except the README demo GIF. The storyboards, GIFs, screenshots and graphs
  are written to `.dev/journeys/storyboards/`. The committed ones are deleted and the folders ignored, and
  `journey-check` refuses a tracked file there.
- **Journeys pass or fail as tests.** `journey-check` no longer compares pictures with committed ones. It still
  fails when a journey fails, when shared steps look different between paths, or when the demo GIF is out of date.
- **Selective runs.** Each journey declares the UI areas it goes through as Playwright tags (`@control`, `@popup`,
  `@setup`). A changed file in `mod/<area>/` runs the journeys with that tag; a changed journey file runs that
  journey. Shared mod code, the runner, Earful's code and protocol, and the environment run every journey. One
  selector serves `just check` and CI.
- **A small regrouping of the mod** (no behaviour change): `mod/control/`, `mod/popup/`, `mod/setup/` and shared
  `mod/lib/`, with `main.js` a thin entry, so each file belongs to one area.
- **`just check` runs only the affected journeys**, against the merge base with `origin/main`, and skips those that
  already passed for the same inputs.
- **CI:** the check job uploads the run's storyboards as an artifact, and a separate workflow posts one comment on
  the pull request with the link. On main, every UI-relevant merge runs all journeys and publishes them on GitHub
  Pages, the reference for main.
- **Docs:** CONTRIBUTING, the two journey READMEs, the mod's CONTRIBUTING, `docs/architecture.md`, the AGENTS.md
  item on the design canvas, and the open changes whose tasks say "regenerate its storyboard".

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `repo/repo-foundation`: "Executable user journeys" no longer checks committed storyboards; new requirements
  for selective runs and for storyboards in CI.
- `repo/readme-demo`: the demo GIF stays committed and checked, without committed frames, and only when its
  journey runs.

## Impact

- Changed: `scripts/journeys/` (selector, output folder, `run.ts`, reporter, the journey recipes moved to
  `scripts/journeys/journeys.just`), `modules/herdr-voice/mod/` (files moved), its journeys (tags),
  `.github/workflows/ci.yml` (artifact upload), `scripts/check/actions.ts` (new allowed actions, paths kept equal to
  `scripts/journeys/PATHS`), `.gitignore`, docs.
- New: `scripts/journeys/select.ts`, `scripts/journeys/PATHS`, `.github/workflows/journeys.yml` (main and Pages),
  `.github/workflows/journeys-comment.yml` (the pull request comment).
- Deleted: `modules/herdr-voice/docs/journeys/` and `scripts/journeys/sample/docs/journeys/`. Removing them from the
  history is a separate step, not part of this change.
- The owner turns on GitHub Pages with "GitHub Actions" as its source; agents' tokens cannot.
- Depends on `add-repo-foundation` being archived first: its "Executable user journeys" requirement is what this
  change modifies. Works beside `add-agent-exploratory-testing` (design 9).
