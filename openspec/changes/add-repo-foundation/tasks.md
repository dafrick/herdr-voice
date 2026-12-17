# Tasks

## 1. Layout and project files

- [x] 1.1 Create the layout from `docs/architecture.md` (`modules/earful/` workspace with three crates, clients/ts, schema; `modules/herdr-voice/mod/`; `modules/clerical/`; docs); verify `cargo build` succeeds
- [x] 1.2 Keep the Apache-2.0 LICENSE; add SECURITY.md, issue templates and a PR template with a security review item
- [x] 1.3 Add a `CODEOWNERS` in each module and `.github/CODEOWNERS` with the shared paths (`docs/adrs/`, `openspec/`, `.github/`, justfiles, lock files, security settings) and a generated module section; add `just codeowners-gen` (design 2f, ADR 0003)
- [x] 1.4 Add README.md, CONTRIBUTING.md (including the manual non-Nix setup), AGENTS.md and CLAUDE.md (`@AGENTS.md`) at the root, and in each module (ADR 0003), with the module context from design 2e
- [x] 1.5 Add `scripts/check/docs`: every module has its five files, CLAUDE.md is only the pointer, `.github/CODEOWNERS` matches the generator, links resolve; run it in `just check`; verify with a missing file and a stale CODEOWNERS
- [x] 1.6 Add `scripts/check/module`: no module reaches into another's folder except Earful's published schema and client paths (design 2f); verify with a deliberate import

## 2. Tooling

- [x] 2.1 `flake.nix` with the pinned toolchain, dev shell and `packages.earful`; verify `nix develop -c just check` in a fresh clone
  - Done in PR 1b: `flake.nix`, `flake.lock`, `rust-toolchain.toml`, the dev shell (`nix/shell.nix`), pinned herdr-app and herdr-core packages, `.envrc`. `nix develop -c just check` passes with the root justfile of PR 1a.
  - PR 1f: `packages.earful` (`nix/earful.nix`, design 5): baseline CPU build from `Cargo.lock`, `ggmlV3` and `vulkan` overrides; `nix build .#earful` and `nix flake check` build it, and `checks.earful-version` runs it.
- [x] 2.2 `justfile` per design 2: groups, doc comments, `help` as default, module justfiles imported, `fmt-check` and `lint-check` (clippy `-D warnings`); verify a deliberate failure in each check is reported by name
  - Done in PR 1b: `fmt`, `fmt-check`, `lint-check`, `lock-check` (Cargo, pnpm, flake), `check_steps`; a deliberate format error and a clippy warning in `earful` each stopped `just check` with the step's name. The type check for `scripts/` is `script-type-check` (PR 4).
- [x] 2.2a `just-check`: every recipe has a doc comment and a noun-verb name; verify with an undocumented recipe
- [x] 2.3 Schema generation (`schemars` → OpenRPC) and TS client generation; `schema-check` and `client-check`; verify drift is caught
- [x] 2.4 `compat-check` against the last release's schema (skipped before the first); verify with a fixture schema
- [x] 2.5 `deny.toml` (advisories, licence allow-list, sources) and `pnpm audit` in `deps-check`; verify with a fake GPL crate and a crate with a known advisory
  - Tests run offline: a fake GPL crate, a vendored fake crate with an advisory in a local RustSec database, a fake npm registry for `pnpm audit`.
- [x] 2.6 `secrets-check` (gitleaks config and pre-commit hook); verify with a fake token
- [x] 2.7 `vet-check` with imported audits and `supply-chain/`; verify a new unaudited crate fails
  - `vet-check` also fails on an exemption without `notes`. Earful trusts dtolnay and BurntSushi (as the imported Mozilla, ISRG and Bytecode Alliance sets do) and exempts schemars and schemars_derive 1.2.3 with notes until they are audited (PR 4).
- [x] 2.8 `clerical` per design 2d with a passing and a failing fixture per rule; `cli-check` runs it against the placeholder binary; verify a command that prompts fails (until the Earful placeholder of task 4.3 lands, `cli-check` runs clerical against itself; that task adds the Earful target)
- [x] 2.9 `suppress-check` and the lefthook pre-commit hook per design 2c; verify a suppression without a reason fails and a staged format error is caught on commit
  - Verified on commit in a scratch clone with the hook installed: a staged unformatted file stopped the commit with `fmt-check`.

## 2b. Journeys and model tests

- [x] 2.10 Journey runner per design 2g: Playwright config, `journey` helper, `herdr` fixture on the pinned herdr-app sandbox, reporter (graph, HTML storyboard, GIFs, index); verify with a sample journey of two paths against the placeholder mod
  - Done in PR 1d with the runner's own sample mod (`scripts/journeys/sample/`), since the herdr-voice mod is still empty; starting Earful in test mode waits for `add-voice-dictation`.
- [x] 2.11 `just journey-run` and `journey-check`; verify a changed step and a stale storyboard both fail
  - Done in PR 1d. `journey-check` is in `just check`, and passed in CI on the ubuntu runner.
- [x] 2.12 `just model-test` skeleton and model cache per design 2h; verify a checksum mismatch fails
  - Done in PR 1d: the model cache and the recipe; the tests themselves come with `add-voice-dictation`. The workflow is 3.1c.

## 3. CI

- [x] 3.1 Pull-request workflow running `nix develop -c just check` with Nix store caching; a final job named `required` that needs every other job, because the `main` ruleset requires exactly that check (adding jobs then needs no ruleset change)
- [x] 3.1a `actions-check` rule: every `run:` step is `nix develop -c just <recipe>`; verify a direct `cargo test` step fails (ADR 0019)
- [ ] 3.1b Dev container and its Linux hardware variant per design 2i; verify `just check` and a sample journey run inside it, and the microphone and Vulkan inside the Linux variant
  - Config files added in PR 1b (not yet run in a container); the verification remains.
- [x] 3.1d Host isolation per design 2i: recipes point XDG folders at `.dev/`, `just dev-clean`; verify nothing is written under `$HOME` during `just earful-run`
  - PR 1d: `scripts/dev.ts env` and `just dev-clean`, used by the journeys and `model-test`; a journey run with an empty `HOME` left it empty.
  - Done in PR #37: `just earful-run` (builds, then runs `earful serve` through `scripts/dev.ts env --`). Verified 2026-12-17 with a 20 s run: find/mtime snapshots before and after of the whole of `$HOME` (except `~/.claude`, `~/.browser-profile`, `~/.cargo`, `~/.npm`, `~/.cache/nix` and `~/projects`, which other agents and tools write all the time), and of `/tmp`, `/var/tmp` and `/run/user/<uid>`. Nothing under `$HOME` changed except the mtime of `~/.local/state/herdr-core/default/execs`: that is the machine's own `herdr-core serve` (a long-running process) and not Earful, because the idle `earful serve` never contacts herdr (its herdr sink connects only when delivering a dictation) and no Earful code names that file. Earful's files were in `.dev/` and `/tmp/hv-<hash>`; `just dev-clean` removed both.
- [x] 3.1c `model-test.yml`: nightly, path-filtered pull requests, on demand, issue on nightly failure (design 2h)
  - Done in PR 1e: `actions-check` keeps the workflow's paths equal to `PATHS`; `just model-test` runs `tests/models/`; the issue is opened or commented by `just model-failure-report` (tested with a fake `gh`). It ran on the pull request and found that cancelling does not stop inference (`cancel_stops_inference`), an engine bug for `add-voice-dictation`.
- [x] 3.2 herdr-app in CI: pinned download and headless `herdr-app check`, or the `tsc --checkJs` fallback; record which works in design.md
  - Done in PR 1e: headless `herdr-app check` works on the runner (`mod-check` in `just check`, design 3); no fallback.
- [x] 3.3 Nix build job for changes under `modules/earful/` or `flake.nix`
- [x] 3.4 Harden workflows: actions pinned to commit hashes, read-only default token, `actions-check` (zizmor); verify an unpinned action fails
- [x] 3.5 Dependabot for actions, cargo, `flake.lock` (`nix`) and dev container features (one-week cooldown; security updates immediate once the owner enables them in the repo settings); CodeQL as a workflow, OpenSSF Scorecard (branch ruleset and private vulnerability reporting are done, design 3a)
- [x] 3.6 Require code owner review in the `main` ruleset (design 3a); verify a change under `.github/` waits for an owner

## 4. Releases

- [x] 4.1 Earful release workflow (matrix, SHA256SUMS, schema asset, all-or-nothing); verify with a pre-release tag
  - Built in PR 1e (design 5) and run as a dry run on the pull request: every build, pack and smoke test passed on x86_64 and aarch64 Ubuntu 22.04 runners. Verified by the published pre-release `earful-v0.1.0-rc.1` (both tarballs, `SHA256SUMS`, `earful.openrpc.json`).
- [x] 4.2 Mod release workflow with `lock-check`; verify with a pre-release tag
  - Verified with `herdr-voice-v0.1.0-rc.1`, run 49954112709 (`pack` and `publish` succeeded; a pre-release): the zip has 26 files including `LICENSE`; `SHA256SUMS` verifies; the zip's `earful.lock.json` matches `earful-v0.1.0-rc.1` (version, protocol 1.0.0, both tarball URLs and SHA-256s).
  - Built in PR 1e and run as a dry run; `lock-check` checks `earful.lock.json` against the release (fake-release tests).
- [x] 4.3 Placeholders: `earful version --json`, `Hello` type, empty mod; verify the pre-release binaries print the tag's version
  - PR 1e: the placeholder mod (passes `mod-check`); the pack's smoke test fails unless every binary prints the Cargo version, and publishing fails unless the tag is that version. Verified: `earful version --json` on the published x86_64 tarball of `earful-v0.1.0-rc.1` prints 0.1.0-rc.1, protocol 1.0.0.
- [x] 4.4 One tarball per architecture with the CPU and Vulkan builds (design 5, `add-voice-dictation` design 5); verify the tarball starts on CPU on a machine without `libvulkan.so.1`
  - PR 1e: the entry point never links `libvulkan.so.1` (`elfCheck`), and on the aarch64 runner, which has no Vulkan loader, the tarball started on CPU. Reopened after review and done again: with whisper.cpp linked (sessions, #13), the dry run's smoke test (run 49712263817) found baseline `[REPACK]`, v3 `[SSE3, SSSE3, AVX, AVX2, F16C, FMA, BMI2, REPACK]`, x86_64 Vulkan `[REPACK]`, aarch64 `[NEON, ARM_FMA, REPACK]`; aarch64's Vulkan build is not started there (no loader).
- [x] 4.5 Third-party licence notices in the Earful tarball (whisper.cpp, ggml, the crates; the static libc++ needs none); blocks the first tag
  - PR 1f: `THIRD-PARTY-NOTICES` from `just notices-gen` (cargo-about, and AWS-LC, whisper.cpp, ggml, the Vulkan headers, the zig runtimes and the Rust standard library from their own licence files; a template left unfilled fails), `notices-check` in `just check`, packed by `earful-release-pack`, which refuses stale notices (design 5). libc++ does need its licence after all: its older code is also NCSA/MIT. No glibc notice (the startup files carry the FSF's linking exception); the models are downloaded, not shipped; the mod bundles nothing.
- [x] 4.6 Measure ggml's own thread pool against OpenMP (`GGML_OPENMP=OFF` in release builds) with the model tests and record it in design 5

## 5. Architecture decision records

- [x] 5.1 Add `docs/adrs/template.md` and ADRs 0000–0019 (already in the repo)
- [x] 5.2 `just adr-new "Title"`: copy the template to the next number, fill title, date and status Proposed, print the path
- [x] 5.3 `just adr-list [path] [--verbose] [--json]` per design 2a: number, status and title by default; verbose adds the other fact lines and the summary; with a path, only records whose scope covers it; verify on fixtures
- [x] 5.4 `just adr-check` in `just check` per ADR 0000 and the "ADR check cases" requirement: sections and fact lines in order, file name matches number, summary one sentence of at most 100 words, valid status and no Proposed, Supersedes and Superseded by match, Overrides point to broader records, Authors are GitHub handles, Enforced by names existing checks, scopes valid and matching, links resolve; verify each with a failing fixture
- [x] 5.5 Accept or reject ADRs 0000–0019 once review agrees
