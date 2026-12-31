# Design

## Context

ADR 0026 names the paths the owner approves; `.github/CODEOWNERS` lists them. GitHub does not hold a pull request
for a code owner when the ruleset requires no approvals (proposal).

## Decisions

1. **The decision runs on `pull_request_target` and checks out nothing.** That trigger runs the base branch's
   workflow, so a pull request cannot change the logic or the CODEOWNERS it is judged by: the script reads
   `.github/CODEOWNERS` through the API at the commit the workflow runs from (`GITHUB_SHA`), and the pull request,
   its changed files (with the old name of a renamed file) and its reviews through the API, every page. The token can
   read contents and pull requests, nothing more. The owner's latest review that is an approval, a request for
   changes or a dismissal decides; comments do not. It passes only when that review is an approval whose commit is
   the head the API reports now; when that head is newer than the event's, it fails and the newer run decides. It
   fails closed when CODEOWNERS cannot be read or GitHub lists fewer files than the pull request has (its limit is
   3000). Patterns match as on GitHub for what CODEOWNERS uses: a leading or inner `/` anchors at the root, a
   trailing `/` is everything under that folder, `**` any number of folders, `*` and `?` one folder at most, and the
   last matching line decides.
2. **Reviews re-run the decision from a second workflow.** A review does not trigger `pull_request_target`, so
   `owner-approval-rerun.yml` runs on `pull_request_review` (submitted, edited, dismissed) and re-runs the latest
   `pull_request_target` run of `owner-approval.yml` for the head commit, branch and repository of the pull request
   (another pull request can share the commit); that run's job is the one that turns green. A run still going may
   have read the reviews before this one, so the job waits for it to end, polling within its timeout, and then
   re-runs it.
   It is a file of its own because in the same file a review event would also post a skipped `owner-approval`
   check, which GitHub counts as passing, and would run the pull request's version of the workflow. Its token can
   only manage Actions runs. When there is no such run, the run does not end in time, or GitHub refuses the re-run
   (a fork's read-only token), it fails and says to re-run by hand. Two pull requests from the same branch of the
   same repository into different bases cannot be told apart this way; the newest run of the two is re-run.
3. **The logic is inline Python, tested as written.** Checking out the base commit to run a repo script would need
   Nix and the dev shell in a job that should take seconds, and a checkout in a `pull_request_target` job is what
   such workflows go wrong with. So each job runs one `python3 -I - <<'PY'` script (the runner's Python, standard
   library only), and `scripts/owner-approval.test.ts` takes that step's text from the workflow and runs it against a
   loopback fake of the API. `actions-check` allows this for exactly these two jobs (`inlineScriptJobs`), only when
   the job uses no action, neither it nor its step sets `if:` or `continue-on-error:` (either could pass the job
   without the script deciding), the heredoc is quoted and ends on the script's last line, and no `${{ }}`
   expression is in it (the scripts read the event from `GITHUB_EVENT_PATH`). File names are printed as JSON strings,
   so a newline in one cannot start a line the runner reads as a workflow command.
4. **zizmor's `dangerous-triggers` is ignored on that one trigger,** with the reason on the comment: nothing is
   checked out, no pull request code runs, the token is read-only. `suppress-check` now asks a reason of every
   zizmor ignore comment.

## Risks / Trade-offs

- A pull request could add a workflow with a job named `owner-approval` and post a pass, since the ruleset matches
  checks by name. The check stops mistakes, not a deliberate bypass; releases still wait for the owner in the
  `release` environment.
- Whether GitHub counts a `pull_request_target` check for the ruleset, and whether the job token may re-run a run,
  shows only on a real pull request (tasks 2.2).
