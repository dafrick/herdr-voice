# Design

## Context

ADR 0021 sets the rules; this design says how. Today (main at 17ea159):

- `just journey-run` writes each project's storyboards into its `docs/journeys/`; `just journey-check` (in
  `check_steps`) runs every journey into a copy of the committed output and fails on any difference, with a
  per-pixel tolerance for screenshots. The demo GIF's frames are committed so that a rerun on another machine
  gives the same GIF bytes (`add-readme-demo` design 2).
- 62 paths: 60 in seven herdr-voice journey files and 2 in the runner's sample. In CI's check job of the latest
  main run the journeys took 20.6 minutes, and `journey-check` 22.3 of the job's 26; locally a full run takes about
  25 minutes. Per file, in CI:

  | Journey file | Paths | Minutes |
  |---|---|---|
  | `setup` | 19 | 7.8 |
  | `settings` | 10 | 3.8 |
  | `limits` | 7 | 2.7 |
  | `problems` | 9 | 2.3 |
  | `dictate` | 8 | 1.9 |
  | `paste` | 6 | 1.5 |
  | `demo` | 1 | 0.4 |
  | sample (runner) | 2 | 0.2 |

- The mod's code: `main.js` is both the entry and the mic (`Mic`, about 660 lines); `popup.js` hosts the last
  result and the settings, and setup's flow (`SetupFlow` from `setup.js`); `lib/` mixes area code (`control.js`,
  `leader.js`, `install.js`, `practice.js`, `settings.js`, `footer.js`) with shared code (`rpc.js`, `protocol.js`,
  `known.js`, `earful.js`, `keys.js`, `placement.js`, `devicetest.js`). `main.js` imports the popup and setup, so
  an import graph from the entry reaches every file and cannot tell areas apart.

## Goals / Non-Goals

**Goals:** no generated file in the repo but the demo GIF; most changes run few journeys or none; one selection
rule for `just check` and CI; a pull request links its storyboards; main's reference is always complete and in a
browser.

**Non-Goals:** removing the old pictures from the history (a separate step); path-level selection inside a
journey; sharding the journey run over several CI machines (see decision 10); changing what the journeys assert.

## Decisions

### 1. Output goes to `.dev/journeys/storyboards/`
The reporter writes `<project>/` folders (the same files as today's `docs/journeys/`) and a top `index.html` that
lists the projects. `.dev/` is already ignored and `just dev-clean` removes it. `.gitignore` also gets
`/modules/*/docs/journeys/` and `/scripts/journeys/sample/docs/journeys/`, so an old checkout's leftovers are never
added, and `journey-check` fails on any tracked file under those paths (rule `journey.committed`).

A run that skips some journeys writes the ones it ran in full. The index lists every journey: the ones that ran
link to their files, and the others to main's reference on Pages, marked "not run here". A failing journey writes
no storyboard; its failure screenshots stay in `.dev/journeys/failures/`. Every page names the commit it was built
from.

### 2. Areas: tags on journeys, folders in the mod
A journey file declares its areas as Playwright tags on its top `test.describe` (`{ tag: ["@control", "@popup"] }`).
The areas are the subfolders of the module's `mod/` other than `lib/` and `icons/`. There is no mapping file to
keep: the folder is the area.

Tags list every area a journey goes through, not only the one it is about. A journey that misses one area is
caught only by main's full run (decision 7), so tagging errs on the side of more. The first tags, from what each
file's paths show and assert:

| Journey | Tags |
|---|---|
| `demo`, `dictate` | `@control` |
| `paste`, `problems`, `limits` | `@control`, `@popup` |
| `settings`, `setup` | `@control`, `@popup`, `@setup` |

The palette is not an area: its entries are in `mod.json`, and its commands are the mic's. A change to `mod.json`
runs every journey.

`journey-check` validates the map before it runs anything, so a broken map fails even when nothing is selected
(rule `journey.areas`): every journey file has at least one tag; every tag names an area folder; every area folder
is tagged by at least one journey; a file in one area imports only from its own area and `lib/`, except that
`popup/` may import `setup/index.js`, the flow it hosts. The import rule is a line scan of the plain ES modules.

### 3. The regrouping of the mod (proposed, part of this change, no behaviour change)

```
mod/
  main.js            entry: the mic or the popup, by props.view (shared)
  mod.json keys.json earful.lock.json icons/   (shared)
  control/           the mic: mic.js (Mic, from main.js), control.js, leader.js
  popup/             the popup: popup.js, settings.js, footer.js
  setup/             setup: index.js (from setup.js), install.js, practice.js
  lib/               shared: rpc.js, protocol.js, known.js, earful.js, keys.js, placement.js, devicetest.js,
                     shared.js (the shared-state keys and timings several areas read: SETUP_DONE_KEY,
                     PRACTICE_KEY, PRACTICE_MS, HEARTBEAT_MS, PRACTICE_SESSION_KEY), bars.js (levelBars)
```

`mod-check`, the unit tests in `tests/unit/` (their imports move with the files) and every journey must pass
unchanged. `earful.lock.json` stays where the release tooling reads it, so it is shared: it changes only when Earful
is released.

### 4. What counts as UI-relevant, and what each change runs
The selector (`scripts/journeys/select.ts`, a pure function with its tests, and a thin git wrapper) takes the
changed files and returns the journeys to run, each with the file that selected it. Rules, first match wins:

1. Never selects: `*.real.journey.ts` (the real-audio journeys of `add-agent-exploratory-testing`), `*.md`,
   `*.test.ts` under `scripts/journeys/`, and Rust tests (`modules/earful/crates/*/tests/**`, `**/tests.rs`).
2. **Every journey of every project** for a path in `scripts/journeys/PATHS`:
   - the runner: `scripts/journeys/**` (with its recipes, decision 6), `scripts/dev.ts`, `scripts/lib/repo.ts`;
   - the environment: `flake.nix`, `flake.lock`, `nix/**`, `rust-toolchain.toml`, `.cargo/config.toml`,
     `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`;
   - Earful, since the journeys run against the real service: `modules/earful/crates/**`,
     `modules/earful/Cargo.toml`, `modules/earful/Cargo.lock`, `modules/earful/schema/**` (the protocol),
     `modules/earful/justfile` (the test-mode build);
   - `.github/workflows/journeys.yml`.
3. For a module with `tests/journeys/`:
   - `mod/<area>/**`: the module's journeys tagged `@<area>`;
   - any other file in `mod/`: all the module's journeys;
   - `tests/journeys/<name>.journey.ts`: that journey;
   - any other file in `tests/journeys/` (helpers, the fake agent): all the module's journeys;
   - `docs/demo.gif`: the demo journey, so a hand-edited GIF is checked.
4. Anything else selects nothing: docs, specs, ADRs, other scripts and checks, `modules/clerical/`, Earful's docs,
   tests and supply chain, other workflows.

When git fails, or `origin/main` is missing, the selector selects everything and says why. A deleted file counts
like a changed one. The sample project runs only under rule 2.

What this buys, applied to the last 40 merged pull requests (#9 to #52, mostly the build-out of Earful and the
runner): 10 run no journeys, 1 runs only the journey files it changed, and 29 run everything (14 for Earful, 15 for
shared mod code, the runner or the environment). Per area, from the table above: `@setup` runs 11.6 of the 20.6
minutes, `@popup` 18.1, `@control` all. The large saving is for changes that are not UI, which are the usual case
once the build-out is done; within the mod, setup is the one area that saves much.

### 5. `journey-check`: tests, not pictures
`journey-check` (still in `check_steps`) does, in order: validate the map (decision 2) and refuse tracked
storyboards (decision 1), select (decision 4), skip what the stamp covers (decision 8), run the rest, and fail when
a journey fails or the demo GIF is stale. It no longer copies the committed output or compares graphs, HTML or
screenshots with it; `staleProblems`, the `JOURNEY_OUT_DIR` copy and their tests go. Two comparisons stay, because
they are part of a run, not of committed files: shared steps must look the same on every path (the storyboard shows
one screenshot for them), and the demo GIF (decision 11).

`just journey-check all` runs everything. It prints the selection with the reason for each journey, and with
nothing selected says so and passes.

### 6. Recipes
- `just journey-run [journey…|all]` runs the named journeys (default: the selection) and writes the storyboards,
  printing the path of `index.html`. It also rewrites `docs/demo.gif` when the demo ran and changed.
- `just journey-check [all]` as in decision 5.
- The journey recipes move to `scripts/journeys/journeys.just`, imported by the root `justfile`, so changing them
  falls under rule 2 while the root `justfile` (changed in 12 of the last 40 pull requests, nearly always for
  other checks) runs nothing.

### 7. CI
- **Pull requests**: the check job runs `just check` as today, which runs the selected journeys. A following
  `actions/upload-artifact` step (`if: always()`) uploads `.dev/journeys/storyboards/` and
  `.dev/journeys/failures/` as `storyboards` (14 days), and `summary.json` alone as `journeys-summary`
  (`archive: false`). Nothing is uploaded when no journey ran. The recipe also writes the job summary: the
  journeys, their result, and the reason each ran.
- **Main**: `journeys.yml` runs on a push to main whose paths match `scripts/journeys/PATHS` or the module rules
  (its `paths:` are kept equal to them by `actions-check`, as for `model-test.yml`), and by hand. It runs
  `just journey-run all` and deploys the output with `actions/upload-pages-artifact` and `actions/deploy-pages`,
  in a deploy job that alone has `pages: write` and `id-token: write`. When a journey fails there, the last good
  reference stays up, and the job opens or comments on one issue labelled `journeys`, like `model-test.yml`. This
  full run is the safety net for the selection.
- `actions-check` allows the two Pages actions, each with its reason.

### 8. Skipping what already passed
After a green run, `journey-check` writes a stamp in `.dev/journeys/passed.json`: a hash of the content of every
file the rules of decision 4 can select on, and the journeys that passed with it. A later run skips those journeys
while the hash is the same. So a second push that only fixes a doc after review runs no journeys, though its diff
against main still holds UI files. CI keeps the same stamp in the Actions cache, keyed by the pull request and the
hash; a pull request's caches cannot reach main's or another pull request's.

### 9. The link on the pull request: an artifact and one comment
`journeys-comment.yml` runs on `workflow_run` when CI completes for a pull request. It checks out the default
branch, so it runs trusted code, with `actions: read` and `pull-requests: write` only, and runs
`just journey-comment <run-id>` with the job's token. The recipe downloads only `journeys-summary`, refuses one
over a small size, parses it as JSON and validates it (journey names, counts, the artifact's URL on this repo), and
posts or updates one comment marked by an HTML comment. The comment lists the journeys that ran and their result,
links the `storyboards` artifact and the run, links main's reference for each journey that did not run, and lists
the steps that look different from main's (decision 12). It never opens or serves the storyboards.
`just storyboards-open <pr>` downloads a pull request's artifact with `gh` and opens its index locally.

zizmor flags `workflow_run`; the workflow carries an inline ignore with this reason (ADR 0002).

Rejected: **Pages previews of pull requests**. Pages serves one site per repo, so previews mean a privileged
workflow publishing files made by a pull request's code into the project's site, under `/pr/<n>/`, and a cleanup
job. ADR 0021 forbids it. **Only the job summary**: it cannot show pictures from an artifact, and the link is
two clicks deep in the checks.

### 10. Not now: sharding
Playwright can split the run over several CI machines (`--shard`), and the reporter's output could be merged in a
later job. With the current files the longest shard is setup's 7.8 minutes, plus about 3 minutes per machine to
restore Nix and build Earful's test mode: about 11 minutes of waiting instead of 22, for more CI minutes overall.
Selection removes most runs, so this waits until a full run passes about 30 minutes; splitting `setup.journey.ts`
would come with it.

### 11. The demo GIF without committed frames
The demo's frames (`docs/journeys/demo/*.png`, 0.6 MB) are deleted with the rest. When the demo journey runs,
`journey-check` decodes the fresh and the committed GIF with ffmpeg and compares them frame by frame, with the same
per-pixel tolerance as screenshots, and the frame count and times exactly. `journey-run` rewrites `docs/demo.gif`
only when a frame is beyond the tolerance or the count or times differ, so reruns change nothing.

### 12. "Looks different from main"
When it has network access, the run fetches main's reference graph and screenshots from Pages for the journeys it
ran and lists the steps added, removed, or beyond the tolerance (`lib/output.ts`'s comparison). It is information
for the reviewer, in the summary and the comment, and never fails a run. Without the reference it says so.

### 13. `just check` locally: run the selection, not everything
Measured costs, with local time about 1.2 times CI's:

| What the push changes | Journeys | Time locally |
|---|---|---|
| Today, any change | all 62 paths | about 25 min |
| Docs, specs, ADRs, other scripts, clerical, Earful's tests (10 of the last 40 PRs) | none | 0 |
| A second push after a green run, UI files unchanged | none (stamp) | 0 |
| One journey file | that file | 0.5 to 9 min |
| `mod/setup/` | `settings`, `setup` | about 14 min |
| `mod/popup/` | five files | about 22 min |
| `mod/control/`, shared mod code, Earful, the runner, the environment (29 of the last 40) | all | about 25 min |

Recommendation: `just check`, and so the pre-push hook, runs the selection against the merge base with
`origin/main`, plus the working tree's own changes, minus the stamp. It runs exactly what CI will run for the same
pull request, so CONTRIBUTING's "never push to find out" still holds. Rejected: **all journeys in every check**
(25 minutes for a doc fix); **no journeys locally, CI only** (a red CI after a push, which CONTRIBUTING forbids); **a
fixed smoke set locally** (CI would still fail on what it skipped). Before a release, `just journey-check all`.

### 14. Docs that change (found with `grep -rn "docs/journeys\|storyboard\|0018"`)
- CONTRIBUTING: "Pull request checks" drops `just journey-run` from the typical fixes; "User journeys" says
  where storyboards are (the pull request's comment, main's site, `.dev/journeys/storyboards/`), in one or two
  lines.
- `scripts/journeys/README.md` and `modules/herdr-voice/tests/journeys/README.md`: "Run and update" becomes "Run":
  tags, the selection, where output goes; the demo GIF is the one committed file.
- `modules/herdr-voice/CONTRIBUTING.md`: the `docs/journeys/` row goes; a row for the area folders of `mod/`.
- `docs/architecture.md`: the `docs/journeys/` line goes; the `tests/journeys/` and `scripts/journeys/` lines cite
  ADR 0021.
- The justfile's recipe descriptions, and "ADR 0018" in code comments (mod, runner, Earful's justfile,
  `scripts/release.ts`, `scripts/check/release.ts`, Earful's CONTRIBUTING) become "ADR 0021". ADR 0019 keeps its
  link: accepted records are not rewritten.
- AGENTS.md, the design-canvas item: "until every user journey is a test (ADR 0021)", and "compare the storyboard
  from `just journey-run`, or the pull request's, with the board". The rest stays.
- Open changes whose tasks say "regenerate its storyboard" (`add-send-immediately`, `add-dictation-history`,
  `add-dictation-analytics`, `add-transcript-cleanup`, `add-earful-updates`, `add-dictation-pause`): "tag its
  areas" instead, and "(ADR 0021)".

### 15. With `add-agent-exploratory-testing`
They touch the same runner but do not conflict:
- Real-audio journeys (`*.real.journey.ts`) are never selected, never written to `.dev/journeys/storyboards/`, and
  a change to one runs nothing here (decision 4, rule 1); its spec scenario "Kept apart from the regular journeys"
  holds as written.
- Its plans link journey tests by name, not storyboards, so deleting the storyboards breaks no link; a plan case
  MAY also link main's storyboard on Pages.
- Its design 3 says ADR 0018 has storyboards checked in; that sentence changes to ADR 0021 (task 6.5).
- Both change `scripts/journeys/run.ts` and `playwright.config.ts`; whichever lands second rebases.

## Risks / Trade-offs

- [A journey tagged too narrowly passes in its pull request and fails on main] → Tags err to more areas, review
  checks them, and main's full run opens an issue within one merge.
- [The selection saves little for mod changes, since every journey goes through the mic] → True today; the saving
  is in the other changes. Sharding (decision 10) is the next step if full runs grow.
- [Reviewers stop looking at pictures] → The comment names the steps that look different from main's.
- [A fresh demo GIF differs from the committed one beyond the tolerance only through palette rounding] → If that
  happens in practice, keep the demo's frames committed in `docs/demo/` (0.6 MB) as before; the rest stays.
- [The comment workflow runs with a write token after untrusted code ran] → It runs the default branch's code,
  reads one small JSON file as data, and validates it; the security review (task 7.1) covers it.
- [Pages is off or misconfigured] → Pull request runs do not depend on it; the comment and the index say when
  main's reference is missing.

## Open Questions

- The owner turns on GitHub Pages, source "GitHub Actions" (task 4.4).
