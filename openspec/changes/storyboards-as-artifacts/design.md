# Design

## Context

ADR 0021 sets the rules; this design says how. Today (main at 17ea159):

- `just journey-run` writes each project's storyboards into its `docs/journeys/`; `just journey-check` (in
  `check_steps`) runs every journey into a copy of the committed output and fails on any difference, with a
  per-pixel tolerance for screenshots. The demo GIF's frames are committed so a rerun on another machine gives the
  same GIF bytes (`add-readme-demo` design 2).
- 62 paths: 60 in seven herdr-voice journey files and 2 in the runner's sample. In CI's check job of the latest
  main run the journeys took 20.6 minutes, and `journey-check` 22.3 of the job's 26; locally a full run takes about
  25 minutes. Per file, in CI: `setup` 7.8, `settings` 3.8, `limits` 2.7, `problems` 2.3, `dictate` 1.9, `paste`
  1.5, `demo` 0.4, sample 0.2.
- `main.js` imports the popup and setup statically, so every journey loads every file of the mod. Grouping the
  mod by area would not isolate code at load time, and every journey goes through the mic; so v1 has no areas.

## Goals / Non-Goals

**Goals:** no generated file in the repo but the demo GIF; changes that are not UI run no journeys; one selection
rule for `just check` and CI; a pull request links its storyboards; main's reference is complete and in a
browser; the whole implementation fits one pull request.

**Non-Goals:** UI areas, area tags or regrouping the mod (later, if setup-only pull requests turn out common);
a pull request comment or Pages previews; comparing a pull request's pictures with main's; sharding the run;
removing the old pictures from the history (the coordinator does that after the implementation merges).

## Decisions

### 1. Output goes to `.dev/journeys/storyboards/`
The reporter writes `<project>/` folders (the files of today's `docs/journeys/`) and a top `index.html` listing
the projects. `.dev/` is already ignored and `just dev-clean` removes it. A run writes a storyboard for every
journey it ran, from the paths that ran; when it ran only some paths of a journey (the smoke set, decision 3), the
index says "k of n paths". A failing journey writes no storyboard; its failure screenshots stay in
`.dev/journeys/failures/`. Every page names the commit it was built from.

When the committed storyboards are deleted (decision 9), `.gitignore` gets `/modules/*/docs/journeys/` and
`/scripts/journeys/sample/docs/journeys/`, and `journey-check` fails on a tracked file there (rule
`journey.committed`).

### 2. The selection rule: a list that runs nothing, everything else runs all
`scripts/journeys/select.ts` is a pure function with its tests, plus a thin git wrapper. It takes the changed
files and returns the journeys to run, each with the file that selected it. Each changed file falls into the first
group that matches:

1. **Never run:** `*.real.journey.ts` (the real-audio journeys of `add-agent-exploratory-testing`).
2. **Runs nothing** (the list in `scripts/journeys/select.ts`, kept short):
   - docs and plans: `**/*.md`, `docs/**`, `openspec/**`, `LICENSE`, `**/CODEOWNERS`;
   - other modules and tools the journeys do not use: `modules/clerical/**`, `scripts/check/**`, `scripts/adr.ts`,
     `scripts/release*.ts`, `scripts/notices*.ts`, `scripts/protocol-needs*.ts`, `scripts/model-cache.ts`,
     `scripts/codeowners.ts`, every `*.test.ts` outside `modules/*/tests/journeys/`;
   - tests that are not journeys: `modules/*/tests/unit/**`, `modules/earful/tests/**`,
     `modules/earful/crates/*/tests/**`, `**/tests.rs`;
   - Earful's supply chain and metadata: `modules/earful/supply-chain/**`, `modules/earful/about.toml`,
     `modules/earful/clerical.toml`, `modules/earful/clippy.toml`, `modules/earful/THIRD-PARTY-NOTICES`;
   - workflows the journeys do not run in: `.github/workflows/{codeql,scorecard,model-test,earful-release,herdr-voice-release}.yml`.
3. **Runs that journey:** `modules/<m>/tests/journeys/<j>.journey.ts`, added or changed. A deleted journey file
   runs nothing (there is nothing left to run, and Playwright must not be asked for a missing file).
4. **Runs the smoke set** (decision 3): any other file under `modules/earful/`, except the protocol and test
   mode: `modules/earful/schema/**`, `modules/earful/crates/earful-proto/**`, the test-mode sources
   (`crates/earful/src/session/testmode.rs`, `crates/earful/src/transcribe/script.rs`,
   `crates/earful/src/audio/test_source.rs`) and `modules/earful/justfile` (the test-mode build), which fall
   through to group 5.
5. **Runs every journey of every project:** everything else, including every file the groups above do not name.

The selection is the union over the changed files. Changed files are
`git diff --no-renames --name-only <merge-base>` against the working tree plus untracked files
(`git ls-files --others --exclude-standard`); `--no-renames` lists both sides of a move, so moving a file away from
where it selects journeys still selects them. The merge base is with `origin/main`. Locally, when git fails or
`origin/main` is missing, everything runs and the reason is printed. In CI (`CI` set) that is an error, so a lost
`fetch-depth: 0` cannot turn into a silent full run forever.

What this gives on the last 40 merged pull requests (#9 to #52, mostly the build-out of Earful and the runner):
about 10 run nothing, 1 only its journey files, 7 the smoke set, and 22 everything.

### 3. The smoke set for Earful changes
Paths tagged `@smoke` (a Playwright tag on the test) that drive the protocol end to end with real Earful:

| Journey | Paths | CI seconds |
|---|---|---|
| `dictate` | By key, Cancel, Cold start | 43 |
| `paste` | Pasted | 13 |
| `problems` | No microphone, Transcription fails, Service stops while recording | 44 |
| `setup` | Earful on PATH reused, practice heard | 35 |

About 2.3 minutes for 8 paths. The nightly full run (decision 6) catches what they miss. `journey-check` fails
when no path is tagged `@smoke`, so the set cannot silently become empty.

### 4. `journey-check`: tests, not pictures
`journey-check` (still in `check_steps`) selects (decision 2), skips what the stamp covers (decision 5), runs the
rest, and fails when a journey fails or the demo GIF is stale. It no longer copies the committed output or compares
graphs, HTML or screenshots with it; `staleProblems`, the `JOURNEY_OUT_DIR` copy and their tests go. Two
comparisons stay, because they are part of a run: shared steps must look the same on every path (the storyboard
shows one screenshot for them), and the demo GIF (decision 7). It prints the selection with the reason for each
journey; with nothing selected it says so and passes. `just journey-check all` runs everything.

### 5. The local stamp
After a green run, `journey-check` writes `.dev/journeys/passed.json`: a hash, and the journeys that passed with
it. The hash covers the content of every tracked and untracked file not in groups 1 and 2 of decision 2, plus the
environment the run depends on (`HERDR_APP_BIN`, `EARFUL_JOURNEY_VK_ICD`, `HERDR_VOICE_DEV_DIR` and the dev shell's
store path). It is taken before the run and again after it; when they differ (a file changed during the run), no
stamp is written. A later run skips the stamped journeys while the hash is the same, so a push after review that
only fixes a doc runs no journeys. Journeys cannot run outside the dev shell, so the stamp is only ever written
inside it. CI keeps no stamp: a rerun there costs minutes, not correctness, and every run that ran journeys keeps
its artifact.

### 6. CI
- **Pull requests:** the check job runs `just check`, which runs the selected journeys. An
  `actions/upload-artifact` step (`if: always()`) uploads `.dev/journeys/storyboards/` and `.dev/journeys/failures/`
  as `storyboards` (14 days; nothing when no journey ran). A last step, `just journey-summary` with the job's token
  and `actions: read`, writes the job summary: the journeys that ran, their results, why each ran, and the link to
  the `storyboards` artifact, looked up from the run's artifact list. No other workflow, and no write token.
- **Main:** `journeys.yml` runs nightly and by hand, with no path filter. `just journey-nightly` compares main's
  head with the commit of the last successful full run (from the Actions API) and stops when they are the same;
  otherwise it runs `just journey-run all`. A deploy job, `if: github.ref == 'refs/heads/main'`, publishes the
  output with `actions/upload-pages-artifact` and `actions/deploy-pages`; it alone has `pages: write` and
  `id-token: write`, and the `github-pages` environment allows only `main`. When a journey fails, the site keeps
  the last good reference and the job opens or comments on one issue labelled `journeys`, like `model-test.yml`.
- **Releases:** CONTRIBUTING's release steps gain one: dispatch `journeys.yml` on main at the commit to tag and see
  it green first.
- `actions-check` allows the two Pages actions, each with its reason.

### 7. The demo GIF without committed frames
The demo's frames are deleted with the rest. When the demo journey runs, `journey-check` decodes the fresh and the
committed GIF with ffmpeg and compares them frame by frame with the screenshot tolerance, and the frame count and
times exactly. `journey-run` rewrites `docs/demo.gif` only beyond that, so reruns change nothing. The demo runs only
in full runs (group 5) or when its own file changes.

### 8. Recipes
`just journey-run [journey…|all]` runs the named journeys (default: the selection), writes the storyboards and
prints the path of `index.html`; it rewrites `docs/demo.gif` when the demo ran and changed. `just journey-check
[all]` as in decision 4. `just journey-summary` and `just journey-nightly` as in decision 6.

### 9. Order inside the one implementation pull request
The commits keep `just check` green at every push: first the selector, the new `journey-check` and the CI jobs
(the committed storyboards are then inert, since nothing compares against them); then the docs; last, one commit
that deletes the committed storyboards, adds the `.gitignore` lines and adds the `journey.committed` rule together,
so the rule never fails on files still there. That commit is the one the history rewrite looks for.

### 10. Docs that change (found with `grep -rn "docs/journeys\|storyboard\|0018"`)
- CONTRIBUTING: "Pull request checks" drops `just journey-run` from the typical fixes; "User journeys" says where
  storyboards are (the run's summary, main's site, `.dev/journeys/storyboards/`); "Releases" gains the step of
  decision 6.
- `scripts/journeys/README.md` and `modules/herdr-voice/tests/journeys/README.md`: "Run and update" becomes "Run":
  the selection, the smoke tag, where output goes; the demo GIF is the one committed file.
- `modules/herdr-voice/CONTRIBUTING.md`: the `docs/journeys/` row goes.
- `docs/architecture.md`: the `docs/journeys/` line goes; the journey lines cite ADR 0021.
- The justfile's recipe descriptions, and "ADR 0018" in code comments and Earful's CONTRIBUTING, become "ADR 0021".
  ADR 0019 keeps its link: accepted records are not rewritten.
- AGENTS.md, the design-canvas item: "(ADR 0021)", and compare "the storyboard from `just journey-run`, or the
  pull request's artifact" with the board.
- ADR 0021's Scope gains `.github/workflows/journeys.yml` once that file exists.
- Open changes whose tasks say "regenerate its storyboard" (`add-send-immediately`, `add-dictation-history`,
  `add-dictation-analytics`, `add-transcript-cleanup`, `add-earful-updates`, `add-dictation-pause`): that phrase
  goes, and "(ADR 0021)".

### 11. With `add-agent-exploratory-testing`
- Real-audio journeys are never selected and never written to `.dev/journeys/storyboards/` (decision 2, group 1);
  its scenario "Kept apart from the regular journeys" holds as written.
- Its plans link journey tests by name, not storyboards, so deleting the storyboards breaks no link.
- Its design 3 says storyboards are checked in under ADR 0018; that sentence changes to ADR 0021.
- Both change `scripts/journeys/run.ts` and `playwright.config.ts`; whichever lands second rebases.

## Risks / Trade-offs

- [A wrong entry in the "runs nothing" list hides a broken journey] → The list is short, reviewed, and every
  unknown file runs everything; the nightly run catches the rest within a day.
- [An Earful change breaks a journey outside the smoke set] → The nightly run opens an issue; the next full run
  in a pull request fails for that, too, so fix main first.
- [Reviewers stop looking at pictures] → The summary links the artifact; review asks for it on UI changes.
- [A fresh demo GIF differs from the committed one beyond the tolerance only through palette rounding] → If that
  happens, keep the demo's frames committed in `docs/demo/` (0.6 MB); the rest stays.
- [Between this proposal merging and the implementation, ADR 0021 is Accepted while `journey-check` still works
  as before] → The implementation follows right after.
- [Pages is off] → Pull request runs do not depend on it; the nightly deploy fails until the owner turns it on.
