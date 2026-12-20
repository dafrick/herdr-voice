# Design

## Context

Measured on 2026-12-20 from the last 100 CI runs and one local run:

- `just check` on an idle 8-core machine with a warm build and no journey selected: 2 min 48 s. With a code change
  it also runs every journey, 25 to 32 minutes of it.
- CI's `check` job: 3 to 4 minutes on docs and `main`, 28 to 36 minutes on code pull requests. The extra time is
  `journey-check` (1,300 to 1,950 s); the Rust build cache was restored in every run looked at. An exact miss of the
  `cargo-target` key (a `Cargo.lock` change) cost 1 to 2 minutes, not 30. The 83-minute run was a failed attempt and
  its re-run.
- The repository's Actions caches hold 10.1 GB, over GitHub's 10 GB limit, so the oldest entries are evicted. Pull
  requests save their own copies: the Nix store (1.75 GB each, from `cache-nix-action`, which saves by default) and
  the models (259 MB each). An evicted `main` cache is what makes a run truly cold.
- The `main` ruleset requires branches to be up to date (`strict_required_status_checks_policy`). That, not CI, is
  what sends every open pull request round again after each merge.
- CodeQL is the advanced setup, `.github/workflows/codeql.yml`; default setup is off.

## Decisions

### 1. One mapping, in `scripts/check/quick.ts`

`plan(paths, context)` is a pure function; `contextOf` reads the context from the repo. Each changed path takes the
first group that matches:

1. **Every local check** (`fullSuite`): the flake and `nix/`, the toolchain, `.cargo/`, the dev container, the hooks,
   every lock file and `package.json`, and the settings of cargo-deny, gitleaks and git. So do the scripts
   quick-check itself imports (`selfScripts`: `quick.ts`, the journey selection, `scripts/lib/repo.ts` and
   `tools.ts`), since a bug in one could make it check less, and a path no rule names; the output names the path.
   "Every local check" is `just check` without `journey-check` (`localSteps`): no journey runs in the hook, ever.
   The first hook ran the whole `just check` here, journeys included, and a one-recipe justfile change took 44
   minutes to push. CI runs the journeys whenever their paths change.
2. **The justfile** (`justfileSteps`): `just --dump` of the justfile at each base and in the working tree, compared
   recipe by recipe. A changed, new or removed recipe runs the local checks that are it, depend on it or that it
   depends on (`test` runs its parts, `release-dry-run` runs `mod-check`), plus `just-check` and the checks whose
   recipe or scripts read the justfile (`justfileReaders`). A change to `check`, `quick-check`, a setting, a
   variable such as `check_steps`, or an import is group 1, and so is a justfile `just` cannot read.
3. **Rules** (`rules`). They add up: a path runs the steps of every rule that matches it, so the protocol's
   `Cargo.toml` runs both the protocol checks and the dependency checks. Docs, plans and records run nothing beyond
   the text checks; Earful's supply chain runs `vet-check`; its protocol runs the schema and client checks; a
   manifest runs the dependency checks; the mod runs its tests and herdr-app's checks. `.github/` runs
   `actions-check` and the checks whose scripts read it (`githubReaders`).
4. **Fallbacks**, only for a path no rule matched: the mod's other files run its tests, the scripts run
   `script-test` and `script-type-check`, and any other file of a module with a `Cargo.toml` runs that module's
   rustfmt, clippy and tests, `cli-check` and `protocol-needs-check` (and for Earful `aws-lc-check`).

On top of groups 3 and 4, a script runs every check that uses it (`usedBy`): for each step of `just check`, the
`.ts` files its recipe and the recipes it depends on name (from the root, or from a module's folder through
`source_directory()`), followed through their imports and the repo paths they name, and the files under `scripts/`
whose name one of them mentions, such as `timing-allow.json`. So `scripts/check/docs.ts` runs `docs-check`, and
`scripts/lib/fixture.ts`, which only tests use, runs only the script tests.

The text checks (`alwaysRun`: lock, spec, adr, docs, module, just, secrets, suppress and timing) run on every push.
Each reads the whole tree in seconds, so they run in full rather than on the changed files; that is stricter and
needs no file arguments. `suppress-check` runs there with `--markers-only`: its clippy pass needs a build, which
cost minutes on a records-only push in a clone whose build was stale, and `lint-check` runs the same lints for every
changed Rust module. No changed path at all runs every local check: quick-check never runs less because it found
nothing.

Granularity is the module, not the crate: Earful's crates depend on one another and `earful-test` is one recipe.
`fmt-check` and `lint-check` take module names; with none they check every module, as `just check` calls them, and a
step asked for both ways runs for every module.

Steps run in the order of `check_steps`, with `test` expanded into its parts. Tests on the real repo keep the
mapping whole in both directions: every tracked file is known, every step a rule names is in `check_steps`, every
step of `check_steps` has a rule or is CI's alone (`ciOnly`: `journey-check`), and every `.ts` file a check recipe
names maps to that check.

### 2. What changed

In the hook, what is pushed: lefthook passes git's refs on stdin (`use_stdin`) to `just quick-check --stdin`, which
reads stdin only with that flag, so run by hand it never waits on a terminal or an open pipe. Each pushed commit is
diffed against its merge base with `origin/main`, as CI sees the branch, so a change an earlier push brought is
checked again (`origin/main` is fetched first: a stale one would count main's newer commits as the branch's;
offline it stays as it is, and a fetch still running after a minute is cut off and every local check runs), and
against the remote's old commit when the push builds on it, plus the working tree's changes. After a rebase the old
commit is not an ancestor and is left out: a diff from it would hold every change main brought, and the force push of
#88 fell back to every check for it, since the
checks run on the working tree. The same commits are the bases the justfile is compared with. A pushed ref that is not
HEAD, a tag, or a diff git cannot make runs every local check; a push that only deletes refs checks nothing. Run by hand, `just quick-check` uses the same
rule as the journey selection (`changedFiles` in `scripts/journeys/select.ts`): the diff from the merge base of HEAD
with `origin/main`, with the working tree and untracked files. Without `origin/main` every local check runs.

### 3. CI by changed paths

On `main` the `check` job runs `just ci-check`, every check but the journeys, which run in their own jobs (decision
7). On a pull request it runs `just pr-check`, the same mapping in another
mode: when every changed path asks only for light checks (docs, plans, records, the supply chain, the change logs) and
the journey selection (`scripts/journeys/select.ts`) runs no journey for it, it runs the quick plan, which includes
the text checks, the secrets scan and `vet-check`; any code change, a module's demo GIF, any fail-safe path, or no
change at all runs every check but the journeys, and so do the justfiles, `scripts/check/`, `scripts/lib/` and `.github/`
(`ciFullSuite`), which the hook maps more finely: in CI they change what the checks are. One mapping serves the hook
and CI, and it agrees with the journey selection.

Every check that can block a merge is a job of `ci.yml`, so `required`, the one check the ruleset requires, covers
it: a path-filtered workflow reports nothing when its filter misses, so it cannot be required itself. The model tests
(the `models` filter, equal to `PATHS`: the engine and transcription, the model catalogue, the audio conversion that
feeds the engine, the model tests and their shared helpers, Earful's dependencies, the flake, the toolchain, the
recipes and the workflows) and the aws-lc advisory watch get a job there each; `model-test.yml` and
`advisories.yml` keep only their nightly and weekly runs. `required` passes a job skipped because its filter
matched nothing, and fails one that ran and failed.

The release dry runs run on pull requests that change any workflow, the justfile, what their scripts import
(`actions-check` keeps the paths covering the import graph of `scripts/release.ts` and, for the mod,
`scripts/check/mod.ts`), and the build, packaging, lock and Cargo files. The mod's passes today, so it is the
`mod-release` job of `ci.yml`, behind the `mod-release` filter, and `required` gates on it; `herdr-voice-release.yml`
keeps the tagged release and runs on pull requests no more. Earful's stays in `earful-release.yml`, not required and
not scheduled, until switch-to-transcribe-cpp lands: its build refuses whisper-rs before that (ADR 0022), so it fails
on every pull request that triggers it, as expected. That change moves it into `ci.yml` behind `required` and adds
the nightly run on `main`, skipped when `main` has not moved since the last green run and reported through
`scripts/ci-issue.ts`.

CodeQL runs on `main` and weekly, not on pull requests: `actions-check` (zizmor) covers workflows before the merge.

This alone does not make a code pull request fast: the journeys it selects took about 26 of its 30 to 35 minutes.
Decision 7 shards them.

### 4. Caches saved only from `main`

The Nix store, the Rust build and the models are restored on pull requests and saved only by runs on `main`, so the
repository stays under 10 GB and `main`'s entries are not evicted. The check job saves the x86_64 store; the ARM model test saves the
aarch64 one, the only job on ARM, so it does not start cold. The `cargo-target` key splits into the toolchain
part and the lock part: a run whose lock files changed restores the newest build of the same toolchain, compilers and
flake, which is safe, since only the C toolchain makes an old build unsafe, and Cargo rebuilds what the lock changed.

### 5. Merge queue

Not available: GitHub offers the merge queue only to repositories owned by an organization. The repository is owned
by a personal account.

### 6. Rebase only when it matters

`just rebase-verify <pr>` reads the `main` commit the pull request's latest CI run tested: the `check` job records
the first parent of the merge commit it checked out (`just ci-base-report`, the `ci-base` artifact), and a run
without one asks for a rebase. Commit dates would not do: a commit made before the run but pushed after it would
count as tested. It then takes the files `main` changed since and the files the pull request changes, and a rebase
is needed when:

- the pull request changes a path CI runs every check for, a script a check uses, or a path quick-check cannot map,
  and `main` changed anything: its new check never ran on `main`'s new files;
- `main` deleted or renamed a file, which the docs and link checks of the pull request's files may name;
- the two sets share a file;
- both take a name that must be unique: an ADR number (`adr-check` fails on two ADRs 0024), an OpenSpec change, or a
  spec (the repo has no migrations);
- `main`'s changes include a path CI runs every check for, a script a check uses, or a path quick-check cannot map;
- the checks the two sets run under quick-check's mapping (decision 1), the text checks left out, meet: two edits in
  one crate both run that module's build and tests, and a mod change and a protocol change both run the protocol
  checks. A pull request's own unmappable path meets any check.

Of the workflows, only those `required` depends on count as paths every check depends on: `ci.yml` and any workflow
it calls, read on either side, and shared actions under `.github/actions/`. Any other workflow (a nightly, a release,
#78's `fuzz.yml`) counts only for the recipes its steps run and for `actions-check`, read on its own side (the pull
request's head, or `main`), and for what those recipes read, mapped as quick-check maps a check: the scripts they run,
import or name, and every file of each module their body, their justfile or those scripts name (`earful-fuzz-run`
reads `modules/earful/**`). So `fuzz.yml` against a main that changed a fuzz target or the protocol crate needs a
rebase, since fuzz could otherwise go red on main where nothing watches it. A recipe whose inputs cannot be told (not
in the justfile, or no check and naming nothing) counts as everything, as does a workflow that cannot be read on its
side, and any other `.github/` file.

Otherwise CI's result still holds and the pull request can merge as it is; a docs pull request after a code merge
needs no rebase. This only helps once the owner turns off "Require branches to be up to date" in the `main` ruleset.

A semantic conflict the mapping misses can still turn `main` red. Each workflow that runs on a push to `main`
(`ci.yml`, `codeql.yml`, `scorecard.yml`) has a `main-red` job that runs when one of its jobs failed, and opens one
issue labelled `main-red`, assigned to the repository's owner, or comments on the open one (`just
main-red-report`). The nightly and weekly workflows report their own failures to their own labels. A job in the same
run, rather than a `workflow_run` workflow, needs no trigger that runs with write access on another run's behalf
(zizmor's dangerous-triggers); it has `issues: write` only and runs on `main`'s code. In Scorecard's workflow it is a
job beside `analysis`, which keeps to the actions Scorecard accepts.

### 7. Journeys in six shards

On a push to `main` the shards and the merge run every journey (`journey-check all`): a pull request merged without a
rebase (decision 6) is checked there, and `main-red` opens an issue when it breaks or a job is cancelled; that run's
`journey-results` also feed `just journey-timings-gen`, which refuses results with no passing path that has a
duration. On a pull request they run the journeys it selects.

The journeys run in six `journey-shard` jobs of `ci.yml` at once, a matrix that sets `JOURNEY_SHARD=<i>` and
`JOURNEY_SHARDS=6` in the job's `env:` (a value never goes inline into `run:`), each running `just journey-check`:
the same selection, then its shard of it (`run.ts` `shardOf`). The unit is the path. A path weighs its time on main,
from the checked-in `scripts/journeys/timings.json` (a path with no time there weighs the mean); the heaviest path
goes first onto the lightest shard, so every runner computes the same split from the paths and the file alone.
`just journey-timings-gen` rewrites the file from the `journey-results` artifact of the newest green run on main
(each path's Playwright duration); a stale or missing file only balances worse, it never fails.

A journey's paths may run in different shards because no shard runs the journey reporter: each writes a Playwright
blob report (`runBlob`), and the merge replays all of them through it (`playwright merge-reports`, `mergeBlobs`), so
the storyboards, the check that shared steps look the same, the demo GIF and the results see every path as one run
does. `merge-reports` ignores a reporter's failed status, so the reporter also writes its problems to a file the
merge reads, and a merge without that file fails. `shards.test.ts` runs a stand-in journey both ways: the same
storyboard, the same failure for a shared step that differs between shards, and a path two shards ran caught. By
whole journeys, setup (21 paths, about 7.5 minutes) was the floor; by path, six shards come to about 275 s each,
plus about 2.2 minutes of setup per job.

Each shard uploads its report (`shard.json`: the shard and Playwright's status), its blob and its failures. The
`journeys` job (`if: always()`, with the same `JOURNEY_SHARDS`; a test keeps the matrix and both values equal)
downloads them and runs `just journey-shards-report`. It fails when a shard failed or reported nothing, when the
reporter found a problem, or when, by the results, a selected path did not run, ran more than once or did not pass.
Otherwise it runs the checks an unsharded `journey-check` runs after its run, the demo GIF and the smoke coverage,
over all the paths; then it uploads the `storyboards` artifact and `journey-results`, and writes the summary.
`required` needs the shards and the merge. Locally `just journey-check` is unchanged.

A shard with nothing to run still builds Earful's test mode (restored from the cache), about a minute.

### 8. Raw frames in the settle

The screenshot settle (`settle`) took 54% of the journeys' time in settings and setup, a median of three captures per
step at about 337 ms each in CI. A capture was an `import` to PNG and a `magick` resize to PNG; the settle compared
those resized PNGs. It now grabs raw frames (`sandbox grab`, BMP at full size, about 80 ms where the old capture took
about 270 ms here) and compares them byte for byte, so pixel for pixel at full size, and encodes only the settled
frame (`sandbox encode`, about 100 ms, the same bytes as the old screenshot). The rule is unchanged: `repeats`
identical frames spanning `quietMs`. A change too small to survive the resize now keeps the settle going.

## Risks

- A wrong rule hides a broken check until CI. CI runs every affected check on the pull request, so nothing broken
  merges, except a broken Earful release until switch-to-transcribe-cpp gates its dry run; the unknown-file test and
  the fail-safe paths keep the gap small.
- Without CodeQL on pull requests a finding shows up after the merge, on `main`.
