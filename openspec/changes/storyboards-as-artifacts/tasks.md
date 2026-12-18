# Tasks

Sections 1 to 5 are one implementation pull request, made right after this proposal merges. Each numbered task
is one commit, in this order, so `just check` passes at every push (design 9); section 6 is the archive pull
request. Each task names its failing tests first, then the code that makes them pass. Rewriting the git history to
drop the old pictures is not a task here: the coordinator does it after the implementation merges.

## 1. Selection and journey-check

- [x] 1.1 `scripts/journeys/select.ts`, a pure function, and the git wrapper (design 2), not yet used by `journey-check`. Failing tests first:
  - for a listed doc, root `docs/` and `modules/herdr-voice/docs/demo.gif` (all), an unknown file (`scripts/lib/tools.ts`), a mod file, a journey file alone, a deleted journey file (nothing runs, Playwright is not asked for it), a real-audio journey, an Earful source file (smoke), the protocol schema, `crates/earful/Cargo.toml`, a file that gains or loses `feature = "test-mode"` (all), a move from the mod to `docs/` (all), and several files at once (the union);
  - on a temporary repo: the `--no-renames` diff from the merge base with `origin/main` plus untracked files, a rename, and git failing (everything locally with the reason, an error with `CI` set)
- [x] 1.2 One commit, since each part needs the others: `journey-check [all]` and `journey-run [journey…|all]` as in designs 4 and 8, using the selector; output to `.dev/journeys/storyboards/<project>/` with a top index (design 1); the demo GIF compared frame by frame (design 7). Failing tests first:
  - a moved pixel no longer fails `journey-check`; a failing journey and a stale demo GIF still do;
  - `lib/output.test.ts` and `lib/storyboard.test.ts` for a full and a partial journey, "k of n paths", the commit on every page;
  - a GIF one pixel off passes, one beyond the tolerance and one a frame short fail; `journey-run` rewrites the GIF only beyond the tolerance;
  - then remove the comparison with committed output (`staleProblems`, the `JOURNEY_OUT_DIR` copy) and its tests; keep the shared-step comparison
- [x] 1.3 One commit for the smoke set (design 3), green because its required set is what the mod calls and the tagged paths cover it:
  - Earful's test mode logs, per connection, the methods that reached a handler and the event topics sent, with an Earful test first;
  - the fixture keeps only connections whose `hello` names the mod's client and fails a `@smoke` path with no log;
  - `journey.smoke-coverage`, required set from the method names in `mod/` outside `lib/protocol.js` plus the subscribed topics. Failing fixtures first: a missing method, a missing topic, an empty log, a missing log, a call from a non-mod client (the CLI's `service.stop`), no `@smoke` path at all;
  - the selector: a journey file with `@smoke` before or after the change also selects the smoke set; a test that removes a tag;
  - the `@smoke` tags, through Playwright's `tag` option, on the thirteen paths of design 3 (twelve planned, plus "Insert again after the pane closed" for `result.deliver`), and the new "clear the result" step in "Buttons say they worked"
- [x] 1.4 The local stamp (design 5), by path: failing tests first that a doc change keeps it, a mod change voids it, a changed environment voids it, a file changed during the run writes none, and a smoke stamp leaves the other paths to run in a full selection

## 2. CI

- [x] 2.1 `ci.yml`, check job: `actions/upload-artifact` of the storyboards and failures (`if: always()`, nothing when no journey ran), then `just journey-summary-report` (named so for `just.name`; `if: always()`, `actions: read`), the recipe added here; a test of it with a fake `gh` that the summary links the artifact and names each path's result and reason, for a passing and a failing run
- [x] 2.2 `journeys.yml` (design 6): nightly and by hand, no path filter; `just journey-nightly-run`, added here, runs `journey-check all` and stops when main has not moved since the last run whose journeys job passed (test with a fake `gh`, including a run whose deploy failed); the deploy job only on `refs/heads/main`, alone with `pages: write` and `id-token: write`; on failure one `journeys` issue; the Pages actions added to `actions-check` with their reason; zizmor clean; ADR 0021's Scope gains the file
- [x] 2.3 The release gate (design 6): a `journeys` job running `just journey-check all` in `earful-release.yml` and `herdr-voice-release.yml`, also on dry runs, uploading the failures on failure, that the publish job (only for a pushed tag) `needs:`; review checks the `needs:` (no new check: it is two lines of YAML)
- [ ] 2.4 Owner, after the merge: turn on GitHub Pages with "GitHub Actions" as its source and limit the `github-pages` environment to `main` (agents' tokens cannot); then dispatch `journeys.yml` to publish the first reference

## 3. Docs

- [x] 3.1 CONTRIBUTING ("Pull request checks", "User journeys", the release step of design 6), the two journey READMEs, `modules/herdr-voice/CONTRIBUTING.md`, `docs/architecture.md` (design 10)
- [x] 3.2 "ADR 0018" in code comments, recipe descriptions and Earful's CONTRIBUTING becomes "ADR 0021"; afterwards `grep -rn "0018"` finds only ADR 0018 itself, ADR 0019's link and ADR 0021's Supersedes line, archived changes, this change, and, kept as history of work done under ADR 0018, `add-repo-foundation` (proposal, design 2g) and `add-voice-dictation` (design, tasks 9.0 and 10); a RUSTSEC id in Earful's supply-chain audits and a checksum in its `Cargo.lock` also match
- [x] 3.3 AGENTS.md, the design-canvas item; the open changes' "regenerate its storyboard" tasks and `add-agent-exploratory-testing` design 3 (design 10, 11)

## 4. Removal of the committed storyboards (one commit of its own, last)

- [ ] 4.1 **Remove the committed storyboards**, in one commit that also adds what guards against their return, so the rule never fails on files still there: `git rm -r modules/herdr-voice/docs/journeys scripts/journeys/sample/docs/journeys`, keeping `modules/herdr-voice/docs/demo.gif`; the `.gitignore` lines; the `journey.committed` rule in `journey-check` with its failing fixture (a tracked file under `docs/journeys/`); `just check` passes

## 5. Review

- [ ] 5.1 Security review (ADR 0005): the deploy job's permissions and its guard to main, the token of `journey-summary-report`, the stamp's inputs, and that no pull request job can write to the repo or the site; measure the full run, a docs-only, an Earful-only and a smoke run, and record them in the design

## 6. Archive

- [ ] 6.1 Archive the change (`openspec archive storyboards-as-artifacts --yes`), after `add-repo-foundation` is archived
