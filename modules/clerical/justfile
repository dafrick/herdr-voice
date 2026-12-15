# clerical's recipes, imported by the root justfile. Run `just` from the repo root; here only this file's recipes are found.

# Build clerical
[group('dev')]
clerical-build:
    cargo build --locked --manifest-path {{source_directory()}}/Cargo.toml

# Run clerical's tests
[group('dev')]
clerical-test:
    cargo test --locked --manifest-path {{source_directory()}}/Cargo.toml
