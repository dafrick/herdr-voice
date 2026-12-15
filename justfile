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
check_steps := "test spec-check adr-check docs-check module-check just-check"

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

# Check that every recipe has a doc comment and a group, is named noun-verb, and that check runs every check
[group('check')]
just-check:
    JUST_EXECUTABLE={{quote(just_executable())}} node scripts/check/just.ts
