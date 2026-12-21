## ADDED Requirements

### Requirement: No push-blocking check depends on elapsed time
No test or journey in `just check` or the model tests SHALL pass or fail on how long something took. Tests SHALL
wait for events, gates, barriers or a fake clock. Time SHALL appear only as the suite's hang ceiling, at least a
minute and never lower than before, or as a lower bound marked before the timer under test starts. Shared test
helpers SHALL take no time limit.

#### Scenario: A test asserts a duration
- **GIVEN** a test that asserts something finished in under a second
- **WHEN** `just check` runs
- **THEN** it fails, naming the file, the line and `timing.wall-clock`

#### Scenario: A short limit or a sleep
- **GIVEN** a test that passes a 2-second limit to a receive, or sleeps before it checks a state
- **WHEN** `just check` runs
- **THEN** it fails, naming the file, the line and `timing.limit` or `timing.sleep`

#### Scenario: A hang ceiling or a marked exception
- **GIVEN** a wait bounded by the suite's hang ceiling, or a line marked as an exception with its reason
- **WHEN** `just check` runs
- **THEN** that line passes; a marker without a reason fails

#### Scenario: A busy machine
- **GIVEN** a machine whose 1-minute load is several times its core count
- **WHEN** `just check` runs on a correct tree
- **THEN** no test fails because it ran slowly; the run only takes longer

### Requirement: Timing findings can only go down until none are left
Until the clean-up ends, the timing check SHALL compare each finding's fingerprint, made of its file, its rule and
a hash of its normalized line, with a committed allowlist. It SHALL fail on a fingerprint not in the allowlist,
and on a listed one that is no longer found. Once
the allowlist is empty it SHALL be removed, and only inline markers SHALL remain.

#### Scenario: A new timing test during the clean-up
- **GIVEN** a file with allowed findings
- **WHEN** a change fixes one of them and adds a new sleep in the same file
- **THEN** the timing check fails, naming the new line

### Requirement: Performance is measured every night on two sources
Every night the specs' latency promises and the trends no spec bounds SHALL be measured on the owner's machine and
on GitHub's standard `ubuntu-24.04` runner. Each metric SHALL be the median of five runs. Each night SHALL record
its source, its machine and CPU model, and its commit, and SHALL be compared only with earlier nights of the same
source and CPU model.

#### Scenario: A night on a new commit
- **WHEN** either source measures a commit of `main` that is newer than its last night
- **THEN** that night's medians and spreads are stored, and the run summary shows tonight, the reference, the
  change and the budget for each source

#### Scenario: Main has not moved
- **WHEN** a source's last night is of the same commit
- **THEN** it measures nothing, and the night is recorded as skipped

### Requirement: Results are run artifacts and never block a push or a pull request
Each night SHALL be stored as a workflow run artifact, kept for 90 days. No performance job SHALL have write
access to the repository's contents, run on `pull_request` or `push`, or be required for a merge. A failed
performance workflow SHALL open one issue, or comment on the open one.

#### Scenario: A regression on a pull request's base
- **WHEN** a performance regression is open and someone pushes or opens a pull request
- **THEN** neither the push nor the pull request is blocked by it

#### Scenario: The workflow breaks
- **WHEN** a performance workflow fails
- **THEN** one `perf-job` issue opens, or the open one gets a comment with the run

### Requirement: The owner's machine runs only reviewed code and reports only data
The owner's machine SHALL measure only a commit that is on `main` and passed the required check. It SHALL send
its results to a dispatch-only workflow as signed data. That workflow SHALL accept them only when the dispatch
comes from the owner on `main`, the signature matches the machine's committed key, the payload fits a strict
schema, and the commit is on `main` and passed. The machine SHALL NOT be a GitHub runner.

#### Scenario: A commit not on main
- **WHEN** the machine's job finds that the chosen commit is not an ancestor of `main`
- **THEN** it measures nothing and reports the night as invalid

#### Scenario: A forged payload
- **WHEN** the ingest workflow receives a night with a bad signature, from another actor or branch, with an extra
  key, an unknown metric, a number out of bounds, an oversize string, or a commit that is not on `main`
- **THEN** it stores nothing, fails, and names only the failed check, never the payload's text

#### Scenario: A stolen token without the key
- **WHEN** someone dispatches a well-formed night with the owner's token but without the machine's signing key
- **THEN** the night is refused at the signature check

### Requirement: Performance workflows treat payloads and issues as untrusted
Performance workflows SHALL grant no permissions at the top level, and each job SHALL name only the ones it
needs. Payload inputs SHALL reach scripts only through the environment. Issue bodies SHALL be rendered from
validated numbers, enums, dates and commits only. Only artifacts of `main` runs SHALL be read. A frozen reference
SHALL be read only from the workflow's own block in the issue body, and only when its hash matches.

#### Scenario: An edited reference
- **GIVEN** an open `perf-regression` issue whose reference block was edited by hand, without its hash
- **WHEN** the next night is compared
- **THEN** the block's hash fails, the reference counts as missing, and the issue gets one comment saying so
- **AND** an edit that recomputes the hash passes: the hash catches accidental edits only, and who can edit the
  issue body is the trust boundary

#### Scenario: A night planted on a branch
- **GIVEN** a `night.json` artifact from a run on a branch other than `main`
- **WHEN** a reference is built or the missed nights are counted
- **THEN** that artifact is ignored

### Requirement: A busy or missed night neither passes nor fails the gate
A night on the owner's machine SHALL be marked invalid, with its reason, when the machine was busy, throttled or
noisy. Invalid and missing nights SHALL neither confirm nor clear a regression.

#### Scenario: The machine was busy
- **GIVEN** CPU pressure above the limit during the run
- **WHEN** the night is reported
- **THEN** it is stored as invalid with that reason, and no issue opens or closes because of it

### Requirement: A missed night is reported the next morning
When the owner's machine has no valid result for a night, one issue titled "Nightly performance run missing" SHALL
be opened, or commented on if it is open. It SHALL be assigned to the owner and name the night and the reason,
when one is known. A scheduled GitHub workflow SHALL detect a night with no run at all, independently of the
machine. The next valid night SHALL close the issue with one comment.

#### Scenario: No run arrived
- **GIVEN** the owner's machine was off all night
- **WHEN** the morning check runs
- **THEN** one "Nightly performance run missing" issue opens, assigned to the owner, saying that no run arrived
  for that night

#### Scenario: Another missed night
- **GIVEN** the missing-run issue is open
- **WHEN** the next night is invalid because the machine was busy
- **THEN** the same issue gets one comment naming the night and the busy check that tripped

#### Scenario: Back to valid
- **WHEN** a valid night arrives while the missing-run issue is open
- **THEN** the issue closes with one comment

### Requirement: A metric that stays noisy is a gate problem
A metric left out as noisy on the owner's machine's last three valid nights SHALL open one `perf-noisy` issue for
that metric and machine, assigned to the owner, naming only the metric and the reason `noisy`. The nights SHALL be
counted for that machine alone, whatever other sources sent between them. The next valid night from that machine
that measures the metric SHALL close it with one comment.

#### Scenario: Noisy three nights in a row
- **GIVEN** `exit_ms` was left out as noisy on each of the last three valid nights
- **WHEN** the night is compared
- **THEN** one `perf-noisy` issue opens for `exit_ms`, and a fourth noisy night adds nothing to it

#### Scenario: Clean again
- **WHEN** a valid night measures `exit_ms` while its `perf-noisy` issue is open
- **THEN** the issue closes with one comment

#### Scenario: Another source's nights in between
- **GIVEN** `exit_ms` was noisy on the owner's machine's last three valid nights, with clean GitHub nights between
- **WHEN** the night is compared
- **THEN** one `perf-noisy` issue opens for `exit_ms` on the owner's machine, and a clean GitHub night does not
  close it

### Requirement: The owner's machine gates performance regressions
A metric SHALL be compared with a reference: the median of its last 14 good, valid nights from the owner's
machine in the last 60 days, with at least 5 needed. It SHALL be confirmed as regressed when it is worse than
that reference by more than its tolerance and floor, or breaks its spec budget, on two consecutive valid nights,
or again in a same-night re-run.

#### Scenario: One noisy night
- **GIVEN** a metric over its tolerance on one valid night, and within it in that night's re-run
- **WHEN** the night is compared
- **THEN** no issue opens

### Requirement: One issue per regressed metric, quiet while it lasts
A confirmed regression SHALL open one `perf-regression` issue for that metric, holding the frozen reference. While
the regression lasts the issue SHALL be edited, not commented on. It SHALL be closed with one comment after two
valid nights within tolerance.

#### Scenario: A confirmed regression
- **GIVEN** a metric over its tolerance on two consecutive valid nights
- **WHEN** the second night is compared
- **THEN** one `perf-regression` issue opens with the metric, the reference, the nights, and the commits since
  the last good night

#### Scenario: The reference outlives its artifacts
- **GIVEN** an open regression whose reference nights are older than 90 days
- **WHEN** a night is compared
- **THEN** it is compared with the reference stored in the issue

#### Scenario: A person accepts the new numbers
- **WHEN** a person closes a `perf-regression` issue
- **THEN** the release check no longer refuses, and that metric's reference starts again from the nights from
  the close's date on

#### Scenario: A broken budget is not accepted by closing
- **GIVEN** a `perf-regression` issue for a metric over its spec budget
- **WHEN** a person closes it and the next two nights are still over the budget
- **THEN** the regression is confirmed again; only a pull request that changes the budget accepts it

### Requirement: GitHub runner results are information only
Nights from GitHub's runner SHALL be stored and shown next to the owner's machine's nights. They SHALL NOT open,
close, or gate an issue.

#### Scenario: Only the GitHub runner is slower
- **GIVEN** a metric regressed on the GitHub runner and within tolerance on the owner's machine
- **WHEN** the nights are compared
- **THEN** no issue opens; the summary shows the GitHub numbers

### Requirement: Earful is not released while a regression is open or the gate has been silent for three nights
Earful's release SHALL refuse to publish, in its dry run too, while a `perf-regression` or `perf-noisy` issue is
open. It SHALL
name each open issue and its metric, and say how to clear the block. After one or two consecutive nights without
a valid result from the owner's machine, the release SHALL print a prominent warning. After three or more it
SHALL refuse, naming the nights. The count SHALL be derived from the stored nights.

#### Scenario: A regression is open
- **GIVEN** an open `perf-regression` issue for `state_publish_ms`
- **WHEN** an Earful release runs
- **THEN** it stops before publishing and names the issue, the metric, and "fix it, or close the issue to accept
  the new numbers"

#### Scenario: One missed night
- **GIVEN** last night had no valid result from the owner's machine, and no `perf-regression` issue is open
- **WHEN** an Earful release runs
- **THEN** it goes on and prints a warning that names the issue

#### Scenario: Three missed nights
- **GIVEN** no valid night from the owner's machine on each of the last three nights
- **WHEN** an Earful release runs
- **THEN** it stops before publishing and names the three nights; after the next valid night it goes on
