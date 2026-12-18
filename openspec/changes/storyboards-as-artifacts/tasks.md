# Tasks

Each task writes its failing test first, then the code that makes it pass. Sections 1 to 7 are one implementation
pull request, made right after this proposal merges; section 8 is the archive pull request. The archive needs
`add-repo-foundation` archived first (its "Executable user journeys" requirement is what this change modifies).
Rewriting the git history to drop the old pictures is not a task here: the coordinator does it after the
implementation merges.

## 1. Selection

- [ ] 1.1 `scripts/journeys/select.ts` as a pure function (design 4): changed files, journey tags and area folders in, journeys with the file that selected each out; tests for every rule: a `PATHS` file, an area file, a shared mod file, a journey file, a helper, `docs/demo.gif`, a real-audio journey, a Markdown file, an Earful Rust test, a deleted file, a file nothing selects
- [ ] 1.2 `scripts/journeys/PATHS` (design 4, rule 2); `actions-check` keeps `journeys.yml`'s `paths:` equal to it and the module rules, as for `model-test.yml`; a failing fixture first
- [ ] 1.3 The changed files from git: merge base with `origin/main`, the working tree and untracked files; everything selected, with the reason, when git fails or `origin/main` is missing; tests on a temporary repo
- [ ] 1.4 The map check in `journey-check` (design 2, rule `journey.areas`): failing fixtures first for a journey without a tag, an unknown tag, an area no journey tags, and an import across areas; then the area tags on each herdr-voice journey file, from design 2's table, each checked against what its paths go through
- [ ] 1.5 The stamp (design 8): `.dev/journeys/passed.json`, the hash of every file the selection reads; tests that a doc change keeps it and a UI file change voids it

## 2. Regroup the mod (no behaviour change)

- [ ] 2.1 Move the mod's files into `control/`, `popup/`, `setup/` and `lib/` (design 3): `Mic` from `main.js` to `control/mic.js`, the shared keys and timings to `lib/shared.js`, `levelBars` to `lib/bars.js`; unit test imports follow; `mod-check`, `just test` and `just journey-check all` pass with no journey changed but its tags

## 3. Runner and recipes

- [ ] 3.1 Output to `.dev/journeys/storyboards/<project>/` with a top index (design 1): a filtered run writes the journeys it ran in full; the index links the others to main's reference, marked "not run here"; every page names its commit; tests in `lib/output.test.ts` and `lib/storyboard.test.ts`
- [ ] 3.2 `journey-check` as in design 5: the map, the refusal of tracked storyboards (rule `journey.committed`, a failing fixture first), the selection, the stamp, the run; remove the comparison with committed output and its tests; keep the shared-step comparison
- [ ] 3.3 The demo GIF compared frame by frame within the tolerance, frame count and times exactly (design 11); `journey-run` rewrites it only beyond that; tests with a GIF one pixel off and one a frame short
- [ ] 3.4 Recipes (design 6): `journey-run [journey…|all]`, `journey-check [all]`, `storyboards-open <pr>`, moved to `scripts/journeys/journeys.just` and imported by the root `justfile`; `just help` descriptions
- [ ] 3.5 "Looks different from main" (design 12): fetch main's reference for the journeys that ran, list added, removed and changed steps; never fails; tests with a local copy of a reference and with none
- [ ] 3.6 `summary.json` and the job summary (design 7): journeys, results, reasons, differences; tests

## 4. CI

- [ ] 4.1 `ci.yml`, check job: upload `storyboards` and `journeys-summary` after `just check` (`if: always()`, nothing when no journey ran); restore and save the stamp in the Actions cache by pull request and hash (design 8)
- [ ] 4.2 `journeys.yml` (design 7): main pushes on `PATHS` and the module rules, and by hand; `just journey-run all`; `actions/upload-pages-artifact` and `actions/deploy-pages` in a deploy job with only `pages: write` and `id-token: write`; on failure one `journeys` issue; both actions added to `actions-check`'s allowed list with their reason; zizmor clean
- [ ] 4.3 `journeys-comment.yml` and `just journey-comment <run-id>` (design 9): `workflow_run`, default branch, `actions: read` and `pull-requests: write`; the summary downloaded, size-capped and validated; one comment, updated in place; tests with a fake `gh` first, for a valid summary, an oversized one and one with a foreign URL; the zizmor ignore with its reason
- [ ] 4.4 Owner: turn on GitHub Pages with "GitHub Actions" as its source (agents' tokens cannot); then a dispatch of `journeys.yml` publishes the first reference
- [ ] 4.5 Measure on the implementation pull request and record in this design: the full run, and with `journey-check` run locally on a docs-only and a `mod/setup/` diff, the selection and its time

## 5. Removal of the committed storyboards (its own commit, after sections 1 to 4 pass)

- [ ] 5.1 **Remove the committed storyboards** in one commit of its own, so the history rewrite can find it: `git rm -r modules/herdr-voice/docs/journeys scripts/journeys/sample/docs/journeys`, keeping `modules/herdr-voice/docs/demo.gif`; the `.gitignore` entries (design 1); `just check` passes. The history rewrite comes later, outside this change

## 6. Docs

- [ ] 6.1 CONTRIBUTING: "Pull request checks" and "User journeys" (design 14)
- [ ] 6.2 `scripts/journeys/README.md`, `modules/herdr-voice/tests/journeys/README.md`, `modules/herdr-voice/CONTRIBUTING.md`, `docs/architecture.md` (design 14)
- [ ] 6.3 "ADR 0018" in code comments, recipe descriptions and Earful's CONTRIBUTING becomes "ADR 0021"; `grep -rn "0018"` finds only ADR 0018 itself, ADR 0019's link and archived changes
- [ ] 6.4 AGENTS.md, the design-canvas item (design 14)
- [ ] 6.5 Open changes: "regenerate its storyboard" becomes "tag its areas" in `add-send-immediately`, `add-dictation-history`, `add-dictation-analytics`, `add-transcript-cleanup`, `add-earful-updates` and `add-dictation-pause`; `add-agent-exploratory-testing` design 3 cites ADR 0021 (design 15)

## 7. Review

- [ ] 7.1 Security review (ADR 0005): the comment workflow (`workflow_run`, its token, the summary read as data), the Pages deploy job's permissions, the stamp cache's scope, and that no pull request job can write to the repo or the site

## 8. Archive

- [ ] 8.1 Archive the change (`openspec archive storyboards-as-artifacts --yes`)
