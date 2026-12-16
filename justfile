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
test: earful-test clerical-test script-test

# Run the tests of the repo scripts in scripts/
[group('dev')]
script-test:
    node --test 'scripts/**/*.test.ts'

# Run the user journeys (Linux) and write their storyboards and GIFs to each module's docs/journeys/ (ADR 0018)
[group('dev')]
journey-run:
    pnpm install --frozen-lockfile --ignore-scripts --silent
    node scripts/dev.ts env -- node scripts/journeys/run.ts run

# Run Earful with real models (slow; not in check): fetch the checksummed models to $XDG_CACHE_HOME/earful-test-models
[group('dev')]
model-test:
    node scripts/dev.ts env -- node scripts/model-cache.ts fetch modules/earful/tests/models/models.json
    @# TODO(add-voice-dictation 16): build Earful with the real backend and run modules/earful/tests/models/ here.
    @echo "model-test: models ready; no model tests yet (add-voice-dictation adds them in modules/earful/tests/models/)"

# Stop leftover journey sandboxes and remove .dev/, where recipes that start herdr-app or Earful keep their files
[group('dev')]
dev-clean:
    node scripts/dev.ts clean

# Format the Rust code of every module in place (rustfmt)
[group('dev')]
fmt:
    node scripts/check/rust.ts fmt

# Install the pre-commit hook (lefthook.yml) in this clone; it runs the fast checks before each commit
[group('dev')]
hook-install:
    lefthook install

# Type-check the repo scripts in scripts/ with tsc (tools from pnpm-lock.yaml, installed without scripts)
[group('check')]
script-type-check:
    pnpm install --frozen-lockfile --ignore-scripts --silent
    pnpm exec tsc --noEmit -p scripts

# Rewrite the module section of .github/CODEOWNERS from modules/*/CODEOWNERS
[group('dev')]
codeowners-gen:
    node scripts/codeowners.ts

# Start a new ADR from docs/adrs/template.md with the next number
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
check_steps := "fmt-check lint-check test script-type-check schema-check client-check compat-check cli-check lock-check spec-check adr-check docs-check module-check journey-check just-check deps-check vet-check secrets-check suppress-check actions-check release-features-check"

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

# Check that the Rust code of every module is formatted (rustfmt); `just fmt` fixes it
[group('check')]
fmt-check:
    node scripts/check/rust.ts fmt-check

# Lint every module's Rust code with clippy; every warning is an error
[group('check')]
lint-check:
    node scripts/check/rust.ts lint-check

# Check that every lock file (Cargo.lock, pnpm-lock.yaml, flake.lock) is committed and up to date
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

# Check that release builds of Earful leave out test mode (cargo tree with the release features)
[group('check')]
release-features-check:
    node scripts/check/release.ts

# Validate every OpenSpec spec and change
[group('check')]
spec-check:
    openspec validate --all --strict

# Check every ADR against ADR 0000 and the repo-foundation spec
[group('adr')]
[group('check')]
adr-check:
    JUST_EXECUTABLE={{quote(just_executable())}} node scripts/adr.ts check

# Check the root and module documents, their links and .github/CODEOWNERS
[group('check')]
docs-check:
    node scripts/check/docs.ts

# Check that no module reaches into another module's folder
[group('check')]
module-check:
    node scripts/check/module.ts

# Run the user journeys (Linux) and fail when a journey fails or its committed storyboard is out of date (ADR 0018)
[group('check')]
journey-check:
    pnpm install --frozen-lockfile --ignore-scripts --silent
    node scripts/dev.ts env -- node scripts/journeys/run.ts check

# Check that every recipe has a doc comment and a group, is named noun-verb, and that check runs every check
[group('check')]
just-check:
    JUST_EXECUTABLE={{quote(just_executable())}} node scripts/check/just.ts

# Check that every lint suppression gives a reason (#[expect(…, reason = "…")] in Rust, a reason after other markers)
[group('check')]
suppress-check:
    node scripts/check/suppress.ts

# Scan the commits, the staged and the unstaged changes for secrets (gitleaks, .gitleaks.toml)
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

# Check the GitHub workflows: zizmor (pedantic), commit-hash pins, read-only tokens, steps that only run recipes
[group('check')]
actions-check:
    zizmor --offline --persona pedantic --no-progress .github/workflows .github/dependabot.yml
    node scripts/check/actions.ts

# Build every package and check of the flake (`nix flake check`); CI runs it when Nix or Earful files change
[group('dev')]
flake-build:
    nix flake check --print-build-logs
