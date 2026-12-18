# Tasks

Sections 1 to 5 are one implementation pull request, made right after this proposal merges, in this order so
`just check` passes at every push (design 9); section 6 is the archive pull request. Each task names its failing
tests first, then the code that makes them pass. Rewriting the git history to drop the old pictures is not a task
here: the coordinator does it after the implementation merges.

## 1. Selection and journey-check

- [ ] 1.1 `scripts/journeys/select.ts`, a pure function (design 2): failing tests first for a listed doc, an unknown file (`scripts/lib/tools.ts`), a mod file, a journey file alone, a deleted journey file (nothing runs, Playwright is not asked for it), a real-audio journey, an Earful source file (smoke), the protocol schema and a test-mode source (all), a move from the mod to `docs/` (all), and several files at once (the union)
- [ ] 1.2 The changed files from git: `--no-renames` diff from the merge base with `origin/main` to the working tree, plus untracked files; locally everything when git fails or `origin/main` is missing, with the reason; in CI a failure; tests on a temporary repo for each, including a rename
- [ ] 1.3 The `@smoke` tags on the eight paths of design 3; a test that `journey-check` fails when no path has the tag
- [ ] 1.4 Output to `.dev/journeys/storyboards/<project>/` with a top index (design 1): a storyboard from the paths that ran, "k of n paths" when partial, the commit on every page; tests in `lib/output.test.ts` and `lib/storyboard.test.ts` for a full and a partial journey
- [ ] 1.5 `journey-check` as in design 4: failing tests first that a moved pixel no longer fails it and that a failing journey and a stale demo GIF still do; then remove the comparison with committed output (`staleProblems`, the `JOURNEY_OUT_DIR` copy) and its tests; keep the shared-step comparison
- [ ] 1.6 The demo GIF compared frame by frame within the tolerance, frame count and times exactly (design 7); `journey-run` rewrites it only beyond that; tests with a GIF one pixel off, one beyond the tolerance and one a frame short
- [ ] 1.7 The local stamp (design 5): failing tests first that a doc change keeps it, a mod change voids it, a changed environment voids it, and a file changed during the run writes none
- [ ] 1.8 Recipes (design 8): `journey-run [journey…|all]`, `journey-check [all]`, `journey-summary`, `journey-nightly`, with their `just help` descriptions

## 2. CI

- [ ] 2.1 `ci.yml`, check job: `actions/upload-artifact` of the storyboards and failures (`if: always()`, nothing when no journey ran), then `just journey-summary` with `actions: read`; a test of `journey-summary` with a fake `gh` that the summary links the artifact and names each journey's reason
- [ ] 2.2 `journeys.yml` (design 6): nightly and by hand, no path filter; `just journey-nightly` stops when main has not moved since the last successful full run (test with a fake `gh`); the deploy job only on `refs/heads/main`, alone with `pages: write` and `id-token: write`; on failure one `journeys` issue; the Pages actions added to `actions-check` with their reason; zizmor clean; ADR 0021's Scope gains the file
- [ ] 2.3 Owner, after the merge: turn on GitHub Pages with "GitHub Actions" as its source and limit the `github-pages` environment to `main` (agents' tokens cannot); then dispatch `journeys.yml` to publish the first reference

## 3. Docs

- [ ] 3.1 CONTRIBUTING ("Pull request checks", "User journeys", the release step of design 6), the two journey READMEs, `modules/herdr-voice/CONTRIBUTING.md`, `docs/architecture.md` (design 10)
- [ ] 3.2 "ADR 0018" in code comments, recipe descriptions and Earful's CONTRIBUTING becomes "ADR 0021"; afterwards `grep -rn "0018"` finds only ADR 0018 itself, ADR 0019's link and archived changes
- [ ] 3.3 AGENTS.md, the design-canvas item; the open changes' "regenerate its storyboard" tasks and `add-agent-exploratory-testing` design 3 (design 10, 11)

## 4. Removal of the committed storyboards (one commit of its own, last)

- [ ] 4.1 **Remove the committed storyboards**, in one commit that also adds what guards against their return, so the rule never fails on files still there: `git rm -r modules/herdr-voice/docs/journeys scripts/journeys/sample/docs/journeys`, keeping `modules/herdr-voice/docs/demo.gif`; the `.gitignore` lines; the `journey.committed` rule in `journey-check` with its failing fixture (a tracked file under `docs/journeys/`); `just check` passes

## 5. Review

- [ ] 5.1 Security review (ADR 0005): the deploy job's permissions and its guard to main, `journey-summary`'s token, the stamp's inputs, and that no pull request job can write to the repo or the site; measure the full run, a docs-only and an Earful-only selection, and record them in the design

## 6. Archive

- [ ] 6.1 Archive the change (`openspec archive storyboards-as-artifacts --yes`), after `add-repo-foundation` is archived
