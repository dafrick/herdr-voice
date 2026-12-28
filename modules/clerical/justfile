# clerical's recipes, imported by the root justfile. Run `just` from the repo root; here only this file's recipes are found.

# Build clerical
[group('dev')]
clerical-build:
    cargo build --locked --manifest-path {{source_directory()}}/Cargo.toml

# From the repo root, a test run that leaves a process running or anything in its TMPDIR fails (the repo's `dev.ts guard`,
# #158, #219); this folder alone has no such guard.
clerical_guard := if path_exists(justfile_directory() / "scripts/dev.ts") == "true" { "node " + quote(justfile_directory() / "scripts/dev.ts") + " guard --" } else { "" }

# Run clerical's tests; a run that leaves a process running or anything in its TMPDIR fails (#158, #219)
[group('dev')]
clerical-test:
    {{clerical_guard}} cargo test --locked --manifest-path {{source_directory()}}/Cargo.toml
