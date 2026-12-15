# Proposal

## Why

Earful and herdr-voice are two pieces released separately from one repo, held together by a versioned protocol.
That only works if the repo itself enforces it: one way to build and test everything, CI that catches protocol and
client drift, and a release pipeline that publishes verifiable artifacts the mod can pin. Doing this first keeps
every later change small and checkable.

## What Changes

- Repo layout from `docs/architecture.md`: `modules/earful/` (Rust workspace: `earful-proto`, `earful`,
  `earful-client`; `clients/ts`; `schema/`), `modules/herdr-voice/mod/`, `modules/clerical/` (a general CLI checker, ADR 0004), `docs/`, `openspec/`.
- A Nix flake with a dev shell (pinned Rust toolchain, clang, alsa-lib, pkg-config, Node for the TS client, just,
  openspec) and package outputs; a documented non-Nix path.
- A `justfile` as the single entry point (ADR 0004): recipes named noun-then-verb, grouped and described;
  `just` and `just help` list them all; `just check` runs every `*-check` recipe and names the one that failed.
- One environment (ADR 0019): every CI job runs a `just` recipe in the Nix dev shell and nothing else; a dev
  container that only enters the dev shell, for Codespaces and for macOS and Windows contributors.
- Executable user journeys (ADR 0018): a Playwright journey runner with a `journey` step helper, a `herdr` fixture
  driving a headless, pinned herdr-app, a reporter writing clickable storyboards, GIFs and an index, and
  `just journey-run` / `journey-check`. The journeys themselves arrive with each change.
- Real-model tests (`add-voice-dictation` design 16): `just model-test` with cached, checksummed models; CI nightly, on relevant paths
  and on demand, opening an issue on a nightly failure.
- GitHub Actions: the same `just check` on every pull request; release workflows for Earful and the mod with
  checksums, all-or-nothing.
- Placeholders that compile: an `earful` binary that answers `version --json`, an empty protocol crate with the
  schema generator, a mod that passes `herdr-app check` and draws nothing.
- Project files: the Apache-2.0 licence, `SECURITY.md`, issue and pull request templates (with a security review item), and
  `CODEOWNERS` per module, merged into `.github/CODEOWNERS` by `just codeowners-gen`, plus owners for sensitive
  paths (ADR 0003). `module-check` keeps modules from reaching into one another.
- Documents (ADR 0003): `README.md`, `CONTRIBUTING.md`, `AGENTS.md` and a one-line `CLAUDE.md` at the root and in
  each module (`modules/earful/`, `modules/herdr-voice/`), with a check that they exist and their links resolve.
- Architecture decision records in `docs/adrs/`: the template, ADR 0000 (how we record decisions, no hand-kept
  index), ADR 0001 (OpenSpec), ADR 0002 (blocking checks for mechanical rules, review for judgment calls), ADR 0003 (documents), ADR 0004 (discoverable
  commands), ADR 0005 (security first), the decisions from `docs/architecture.md` as ADRs 0006–0017, and
  ADRs 0018–0019 (journeys, one environment).
  `just adr-new`, `just adr-list [path]` and `just adr-check`.
- Custom checks live in `scripts/check/` and run through `just check` (ADR 0002).
- Security baseline (ADR 0005): committed lock files used unchanged, `deps-check` (cargo-deny, pnpm audit),
  `vet-check` (cargo-vet), `secrets-check` (gitleaks, also as a pre-commit hook), `actions-check` (zizmor,
  actions pinned to commit hashes, read-only tokens), an update bot with a one-week wait, code scanning, OpenSSF
  Scorecard, branch protection with code owner review, private vulnerability reporting, and a security review for
  every change.

## Capabilities

### New Capabilities

- `repo-foundation`: how the repo is built, checked and released, and the guarantees CI gives.

### Modified Capabilities

None.

## Impact

- Every later change builds on this layout and these checks.
- CI needs a herdr-app binary for `herdr-app check`; see design.
- No user-facing behaviour.
