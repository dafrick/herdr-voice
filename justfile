# The single entry point for every repo task (ADR 0004). Run `just` or `just help` to list the recipes.
# Recipes run from the repo root. Each module's recipes are in modules/<module>/justfile, imported below;
# `module-check` fails when a module's justfile is not imported here.

import 'modules/clerical/justfile'
import 'modules/earful/justfile'
import 'modules/herdr-voice/justfile'

# List every recipe with its group and description (the default)
[group('help')]
help:
    @{{just_executable()}} --justfile {{justfile()}} --list --unsorted

# Run every test: each module's and the repo scripts'
[group('dev')]
test: earful-test clerical-test herdr-voice-test script-test

# Run the tests of the repo scripts in scripts/; a run that leaves a process running or anything in its TMPDIR fails (#158, #219)
[group('dev')]
script-test:
    node scripts/dev.ts guard -- node --test 'scripts/**/*.test.ts'

# Run user journeys (Linux): the named ones, `smoke`, `all`, or by default what the changes select; write their storyboards to .dev/journeys/storyboards/ and rewrite stale pictures (ADR 0021)
[group('dev')]
[positional-arguments]
journey-run *journeys: earful-test-mode-build
    pnpm install --frozen-lockfile --no-trust-lockfile --ignore-scripts --silent
    node scripts/dev.ts env -- node scripts/journeys/run.ts run "$@"

# Run Earful with real models (slow; not in check): fetch the checksummed models to $XDG_CACHE_HOME/earful-test-models, build the release engine worker, then run modules/earful/tests/models/ through it, the engine's own tests in process, the confined engine worker's real-engine test, CPU and Vulkan builds (the Vulkan one on each GPU), the Vulkan build's refusal without Landlock, a release service that loads no Vulkan driver itself, and one without test mode that closes its /proc to other processes; the Vulkan worker ones skipped without a render node
[group('dev')]
model-test: earful-test-worker-build earful-model-worker-build
    node scripts/dev.ts env -- node scripts/model-cache.ts fetch modules/earful/tests/models/models.json
    EARFUL_MODEL_TEST=1 node scripts/dev.ts env -- cargo test --locked --release --manifest-path modules/earful/Cargo.toml -p earful --features test-mode --test models
    EARFUL_MODEL_TEST=1 node scripts/dev.ts env -- cargo test --locked --release --manifest-path modules/earful/Cargo.toml -p earful-transcribe --test engine --test model
    EARFUL_MODEL_TEST=1 node scripts/dev.ts env -- cargo test --locked --release --manifest-path modules/earful/Cargo.toml -p earful-transcribe --features vulkan --test engine
    node scripts/dev.ts env -- cargo test --locked --release --manifest-path modules/earful/Cargo.toml -p earful-transcribe --features test-mode,vulkan --test vulkan
    node scripts/dev.ts env -- cargo test --locked --release --manifest-path modules/earful/Cargo.toml -p earful --features test-mode --test install the_release_service_never_loads_a_vulkan_driver_itself
    node scripts/dev.ts env -- cargo test --locked --release --manifest-path modules/earful/Cargo.toml -p earful --test install a_release_build_service_closes_its_proc_to_other_processes_of_its_user

# Measure Earful's nightly performance metrics (nightly-performance design 5): build the release engine worker the model metrics run in, its test-mode copy the channel's metric runs in, and, on a machine with a GPU render node, its Vulkan build, whose probe decides whether the GPU metrics are measured; fetch the checksummed models unless the night is skipped, build modules/earful/tests/perf/ in release mode, run it five times, check every run and write .dev/perf/runs.json and night.json; on GitHub, skip a commit the last night measured
[group('dev')]
perf-run: earful-model-worker-build earful-perf-worker-build
    node scripts/dev.ts env -- node scripts/perf.ts run

# Compare tonight's night (.dev/perf/night.json) of `source` (github, or machine for the listed machine it names) with the earlier ones on its CPU model, write the summary, and update the perf-regression and missing-run issues (nightly-performance design 9, 12; CI, with GH_TOKEN)
[group('dev')]
perf-report source:
    node scripts/perf-report.ts report {{quote(source)}}

# Verify a machine's night from perf-ingest.yml's inputs (EARFUL_PERF_NIGHT, EARFUL_PERF_SIGNATURE, EARFUL_PERF_MACHINE): actor, ref, signature, schema, commit; write .dev/perf/night.json or refused.json (nightly-performance design 10a; CI, with GH_TOKEN)
[group('dev')]
perf-ingest-verify:
    node scripts/perf-ingest.ts verify

# Open or comment on the missing-run issue for each machine in scripts/perf/machines.json whose last night had no ingest run at all (nightly-performance design 9; CI, with GH_TOKEN)
[group('dev')]
perf-watch-verify:
    node scripts/perf-report.ts watch

# Open an issue labelled perf-job for a failed nightly performance run, or comment on the open one (CI, with GH_TOKEN)
[group('dev')]
perf-failure-report:
    node scripts/ci-issue.ts perf-job "Nightly performance run failed" 'Run `just perf-run` to reproduce it (nightly-performance design 5).'

# Open an issue labelled model-test for a failed nightly model test, or comment on the open one (CI, with GH_TOKEN)
[group('dev')]
model-failure-report:
    node scripts/ci-issue.ts model-test "Nightly model test failed" 'Run `just model-test` to reproduce it (modules/earful/CONTRIBUTING.md, "Real-model tests").'

# Open an issue labelled journeys for a failed nightly journey run, or comment on the open one (CI, with GH_TOKEN)
[group('dev')]
journey-failure-report:
    node scripts/ci-issue.ts journeys "Nightly journeys failed" 'Run `just journey-check all` to reproduce it; the storyboards artifact of the run has screenshots of the failing paths.'

# Check the GitHub advisories of aws/aws-lc-rs and aws/aws-lc, which RustSec may lack, against Earful's Cargo.lock (online, with gh; weekly in CI)
[group('dev')]
advisory-watch-verify:
    node scripts/advisory-watch.ts

# Fuzz Earful's protocol parser (parse_request, the hello parse) and the reader of the engine worker's replies for SECONDS each from the seed corpus in modules/earful/fuzz/corpus (weekly in CI)
[group('dev')]
earful-fuzz-run seconds="60":
    #!/usr/bin/env bash
    set -euo pipefail
    cd modules/earful/fuzz
    for target in request hello replies; do
        work="target/corpus/$target"
        mkdir -p "$work"
        cargo fuzz run --sanitizer none "$target" "$work" "corpus/$target" -- -max_total_time={{seconds}} -max_len=8192 -timeout=10
    done

# Open an issue labelled fuzz for a failed weekly fuzz run, or comment on the open one (CI, with GH_TOKEN)
[group('dev')]
earful-fuzz-failure-report:
    node scripts/ci-issue.ts fuzz "Weekly fuzz run failed" 'Run `just earful-fuzz-run` to reproduce it; the crash input is in the artifacts of the run (modules/earful/fuzz/artifacts).'

# Open an issue labelled advisories for a failed weekly advisory watch, or comment on the open one (CI, with GH_TOKEN)
[group('dev')]
advisory-watch-failure-report:
    node scripts/ci-issue.ts advisories "Advisory watch failed" 'Run `just advisory-watch-verify` to see which advisory affects Earful.'

# Open an issue labelled main-red, assigned to the owner, for a failed run on main of a workflow that runs on push (CI, CodeQL, Scorecard), of a nightly release dry run or of the nightly gallery check, or comment on the open one (CI, with GH_TOKEN)
[group('dev')]
main-red-report:
    node scripts/ci-issue.ts main-red "A workflow failed on main" 'The failed job names its recipe; run it at the failed commit to reproduce it (`just check` for CI). Merges wait until main is green (fast-checks design 6).' --assign-owner

# Write the main this CI run tests, the first parent of the merge commit it checked out, to .dev/ci-base/base.txt (CI, on a pull request)
[group('dev')]
ci-base-report:
    node scripts/rebase.ts record .dev/ci-base/base.txt

# Say whether pull request `pr` must be rebased before it merges: when main changed, since the main its CI recorded, a file it changes, a path every check depends on, a unique name it takes or a check its files run (exit 1), or not (exit 0); with gh
[group('dev')]
rebase-verify pr:
    node scripts/rebase.ts {{quote(pr)}}

# Say whether a release workflow runs: not on the schedule when main has not moved since its last passing dry run (CI's release workflows, with GH_TOKEN)
[group('release')]
release-nightly-verify release:
    node scripts/release-nightly.ts {{quote(release)}}

# Run every journey on main unless it has not moved since the last run whose journeys passed (CI's journeys.yml, with GH_TOKEN; ADR 0021)
[group('dev')]
journey-nightly-run:
    node scripts/journeys/nightly.ts

# Stop leftover journey sandboxes and remove .dev/, where recipes that start herdr-app or Earful keep their files
[group('dev')]
dev-clean:
    node scripts/dev.ts clean

# Format the Rust code of every module in place (rustfmt)
[group('dev')]
fmt:
    node scripts/check/rust.ts fmt

# Install the git hooks (lefthook.yml) in this clone: `just quick-check` before each push, the fast checks before each commit
[group('dev')]
hook-install:
    lefthook install

# Type-check the repo scripts in scripts/ with tsc (tools from pnpm-lock.yaml, installed without scripts)
[group('check')]
script-type-check:
    pnpm install --frozen-lockfile --no-trust-lockfile --ignore-scripts --silent
    pnpm exec tsc --noEmit -p scripts

# Start a new ADR from docs/adrs/template.md with the next number, and print how to finish it (ADR 0000)
[group('adr')]
adr-new title:
    @node scripts/adr.ts new {{quote(title)}}

# List ADRs (number, status, title); give a path to list only those that cover it; --verbose, --json
[group('adr')]
[no-cd]
[positional-arguments]
adr-list *args:
    @node {{quote(justfile_directory() / "scripts/adr.ts")}} list "$@"

# The steps `just check` runs, in this order (design 2); `just-check` fails when a check is missing here.
check_steps := "fmt-check lint-check test aws-lc-check script-type-check schema-check client-check compat-check protocol-needs-check cli-check lock-check spec-check adr-check docs-check module-check mod-protocol-check mod-check mod-call-check journey-check just-check deps-check vet-check secrets-check suppress-check timing-check actions-check release-features-check installer-check notices-check"

# Run every check in a fixed order; stop at the first failure and name it
[group('check')]
check:
    #!/usr/bin/env bash
    set -uo pipefail
    for step in {{check_steps}}; do
        echo "==> $step"
        if ! {{quote(just_executable())}} --justfile {{quote(justfile())}} "$step"; then
            echo "check failed: $step" >&2
            exit 1
        fi
    done
    echo "check: all passed"

# Run the checks the changes since origin/main can affect, or all of `just check` when it cannot tell (the pre-push hook, with --stdin for git's pushed refs; --plan only prints; no journeys or model tests: CI runs those)
[group('check')]
[positional-arguments]
quick-check *flags:
    JUST_EXECUTABLE={{quote(just_executable())}} node scripts/check/quick.ts "$@"

# Run what a pull request needs (CI): every check but the journeys, or only those of `just quick-check` when the changes since origin/main are only docs, plans and records; the journey jobs run journey-check sharded
[group('check')]
pr-check:
    JUST_EXECUTABLE={{quote(just_executable())}} node scripts/check/quick.ts --pr

# Run every check but the journeys (CI on main, whose journey jobs run journey-check sharded)
[group('check')]
ci-check:
    JUST_EXECUTABLE={{quote(just_executable())}} node scripts/check/quick.ts --all

# Rewrite scripts/journeys/timings.json, which balances CI's journey shards, from the journey-results of the newest green CI run on main (with gh), or from a results.json given; commit it
[group('dev')]
[positional-arguments]
journey-timings-gen *results:
    node scripts/journeys/run.ts timings "$@"

# Merge the journey shards CI's journey jobs ran (in .dev/journeys/shards/), then check the pictures and the smoke coverage and write the summary, as an unsharded journey-check does (CI)
[group('dev')]
[positional-arguments]
journey-shards-report *all:
    pnpm install --frozen-lockfile --no-trust-lockfile --ignore-scripts --silent
    node scripts/dev.ts env -- node scripts/journeys/run.ts check --merge "$@"

# Check that the Rust code of every module, or of the modules named, is formatted (rustfmt); `just fmt` fixes it
[group('check')]
[positional-arguments]
fmt-check *modules:
    node scripts/check/rust.ts fmt-check "$@"

# Lint the Rust code of every module, or of the modules named, with clippy; every warning is an error
[group('check')]
[positional-arguments]
lint-check *modules:
    node scripts/check/rust.ts lint-check "$@"

# Check the mod's earful.lock.json online against the Earful release it names (ADR 0016; CI when it changes, and the mod's release)
[group('release')]
earful-lock-verify:
    node scripts/check/earful-lock.ts

# Check gallery/herdr-voice/ online: it must be the published herdr-voice release its mod.json names (CI when it changes)
[group('release')]
gallery-verify:
    node scripts/check/gallery.ts

# Check gallery/herdr-voice/ online as gallery-verify does, and the release zip's build attestation with gh (nightly on main in CI, with GH_TOKEN)
[group('release')]
gallery-release-verify:
    node scripts/check/gallery.ts --attestation

# Write gallery/herdr-voice/ (herdr.dev/mods) from the published herdr-voice release <version>, after the release
[group('release')]
gallery-gen version:
    node scripts/check/gallery.ts write {{quote(version)}}

# Check that every lock file (Cargo.lock, pnpm-lock.yaml, flake.lock) is committed and up to date, and check the form of the mod's earful.lock.json (offline)
[group('check')]
lock-check:
    node scripts/check/lock.ts

# Run clerical, our CLI checker, against our CLIs (ADR 0004): clerical itself, then earful with private XDG folders in .dev/
[group('check')]
cli-check: clerical-build earful-build
    #!/usr/bin/env bash
    set -euo pipefail
    modules/clerical/target/debug/clerical check --config modules/clerical/clerical.toml -- modules/clerical/target/debug/clerical
    dev="$PWD/.dev/cli-check"
    rm -rf "$dev" && mkdir -p "$dev/run" "$dev/home" "$dev/config" "$dev/data" && chmod 700 "$dev/run"
    export HOME="$dev/home" XDG_RUNTIME_DIR="$dev/run" XDG_CONFIG_HOME="$dev/config" XDG_DATA_HOME="$dev/data"
    export PATH="$PWD/modules/earful/target/debug:$PATH"
    modules/clerical/target/debug/clerical check --config modules/earful/clerical.toml -- modules/earful/target/debug/earful

# Check that the builds `just test` made linked the AWS-LC bundled in aws-lc-sys, not a system one
[group('check')]
aws-lc-check:
    node scripts/check/aws-lc.ts

# Check the mod release's installer template, modules/herdr-voice/install.sh: shellcheck (POSIX sh) and its version placeholders
[group('check')]
installer-check:
    node scripts/check/installer.ts

# Check online that the install.sh releases/latest serves is its tag's template with its version, listed in its SHA256SUMS; with a tag, or --released for GITHUB_REF_NAME, that releases/latest is that tag (the mod's release workflow; needs the tags: git fetch --tags)
[group('release')]
[positional-arguments]
installer-verify *tag:
    node scripts/check/installer.ts verify "$@"

# Check that release builds leave out test mode, and that a released version has its CHANGELOG section; a new release feature set goes in scripts/check/release.ts
[group('check')]
release-features-check:
    node scripts/check/release.ts

# Validate every OpenSpec spec and change, and fail on an open change whose tasks are all ticked (archive it)
[group('check')]
spec-check:
    openspec validate --all --strict
    node scripts/check/spec.ts

# Check every ADR against ADR 0000 and the repo-foundation spec; --allow-proposed (the git hooks) lets a Proposed record through for review, which CI refuses
[group('adr')]
[group('check')]
[positional-arguments]
adr-check *flags:
    JUST_EXECUTABLE={{quote(just_executable())}} node scripts/adr.ts check "$@"

# Check the root and module documents and their links and anchors, and that only .github/CODEOWNERS names code owners, with no default owner
[group('check')]
docs-check:
    node scripts/check/docs.ts

# Check that no module reaches into another module's folder, except the paths that module lists under "Published interface", and that the root justfile imports every module's justfile
[group('check')]
module-check:
    node scripts/check/module.ts

# Check every module's mod/ folder with herdr-app check, headless, with its files under .dev/mod-check; writes gpui-kit.d.ts and jsconfig.json there for your editor
[group('check')]
mod-check:
    node scripts/check/mod.ts

# Fail on a call this.<name>() of a method its class lacks, by TypeScript over each mod/ folder with the jsconfig.json mod-check writes (after it in check; not in the release path, which needs no node_modules)
[group('check')]
mod-call-check:
    pnpm install --frozen-lockfile --no-trust-lockfile --ignore-scripts --silent
    node scripts/check/mod.ts calls

# Run the journeys the changes since origin/main select (Linux; `all` for every one) and fail when one fails or a picture is stale (ADR 0021)
[group('check')]
[positional-arguments]
journey-check *all: earful-test-mode-build
    pnpm install --frozen-lockfile --no-trust-lockfile --ignore-scripts --silent
    node scripts/dev.ts env -- node scripts/journeys/run.ts check "$@"

# Write the journeys journey-check ran, their results, why each ran and a link to the run's storyboards artifact to the CI job summary (CI, with GH_TOKEN)
[group('dev')]
journey-summary-report:
    node scripts/journeys/summary.ts

# Check that every recipe has a doc comment and a group, is named noun-verb (ADR 0004; a new verb goes in scripts/check/just.ts), and that check runs every check
[group('check')]
just-check:
    JUST_EXECUTABLE={{quote(just_executable())}} node scripts/check/just.ts

# Check that every lint suppression gives a reason (#[expect(…, reason = "…")] in Rust, a reason after other markers); --markers-only leaves out clippy, which lint-check also runs
[group('check')]
[positional-arguments]
suppress-check *flags:
    node scripts/check/suppress.ts "$@"

# Check that no test depends on elapsed time: clock readings, sleeps and time limits in test code fail unless they name a hang ceiling or carry a `timing:` marker; until the clean-up ends, findings listed in scripts/check/timing-allow.json pass (nightly-performance design 4)
[group('check')]
timing-check:
    node scripts/check/timing.ts

# Drop the entries of scripts/check/timing-allow.json that timing-check no longer finds; it never adds one
[group('dev')]
timing-allow-gen:
    node scripts/check/timing.ts --prune

# Scan the commits, the staged and the unstaged changes for secrets (gitleaks, .gitleaks.toml); a secret that was committed must be revoked
[group('check')]
secrets-check:
    node scripts/check/secrets.ts

# Check dependencies for known advisories, licences, bans and sources (cargo-deny, deny.toml) and pnpm audit
[group('check')]
deps-check:
    node scripts/check/deps.ts

# Check that every third-party crate has a cargo-vet audit or an exemption with notes (supply-chain/ in each module)
[group('check')]
vet-check:
    node scripts/check/vet.ts

# Check the GitHub workflows: zizmor (pedantic), allowed actions pinned to a commit hash (scripts/check/actions.ts), read-only tokens, steps that only run recipes
[group('check')]
actions-check:
    zizmor --offline --persona pedantic --no-progress .github/workflows .github/dependabot.yml
    node scripts/check/actions.ts

# Write modules/earful/THIRD-PARTY-NOTICES: the licences of the crates, whisper.cpp, ggml and the runtimes zig links into Earful's release (cargo-about, offline)
[group('release')]
notices-gen:
    node scripts/notices.ts gen

# Check that modules/earful/THIRD-PARTY-NOTICES is what `just notices-gen` writes from Cargo.lock and the pinned build tools
[group('check')]
notices-check:
    node scripts/notices.ts check

# Build one Earful release variant (baseline, v3 or vulkan) for this machine's architecture, for glibc 2.35, into dist/earful/build/
[group('release')]
earful-release-build variant:
    node scripts/release.ts earful-build {{quote(variant)}}

# Print the size of the x86_64 release builds (the baseline earful and the three worker builds, the whole release folder) as the nightly binary_bytes metric; fails when one is missing or carries debug info
[group('release')]
earful-size-report:
    node scripts/release.ts earful-size

# Pack this architecture's Earful variants into one tarball in dist/earful/, then unpack and run it
[group('release')]
earful-release-pack:
    node scripts/release.ts earful-pack

# Zip the mod with RECIPE.md, preview.png and LICENSE into dist/herdr-voice/ and write install.sh from its template
[group('release')]
herdr-voice-release-pack: mod-check
    node scripts/release.ts mod-pack

# Check a module's release in dist/<module>/ and write SHA256SUMS; only with --publish does it create the GitHub release (CI, on a tag)
[group('release')]
[positional-arguments]
release-publish module *flags:
    node scripts/release.ts publish "$@"

# Build, pack and check both releases for this machine's architecture without publishing anything (ADR 0004)
[group('release')]
release-dry-run: mod-check
    node scripts/release.ts dry-run

# Build every package and check of the flake (`nix flake check`); CI runs it when Nix or Earful files change
[group('dev')]
flake-build:
    nix flake check --print-build-logs
