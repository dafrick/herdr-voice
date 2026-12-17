# Contributing

This guide is for anyone who changes this repo, person or agent. How to use herdr-voice and Earful is in
[README.md](README.md).

## Where things are

| Path | What it holds |
|---|---|
| `modules/` | The modules; every folder here is one (ADR 0003). Each has its own README, CONTRIBUTING, AGENTS.md and CODEOWNERS, which come with the code. |
| `modules/earful/` | Earful, the dictation service (Rust). |
| `modules/herdr-voice/` | The herdr-app mod, Earful's first UI. |
| `modules/clerical/` | clerical, our general CLI checker (ADR 0004). |
| `docs/architecture.md` | How the pieces fit: principles, interfaces, repo layout, order of changes. |
| `docs/adrs/` | Architecture decision records, one file each. |
| `docs/research/` | Notes from research that informed decisions. |
| `openspec/` | Specs (how the software behaves) and changes (what we plan to change). |
| `scripts/` | Repo tools in TypeScript, run by Node with no build step: the ADR tool (`adr.ts`), the CODEOWNERS generator, custom checks in `scripts/check/` (ADR 0002), shared helpers in `scripts/lib/`, the journey runner in `scripts/journeys/`, `dev.ts` (runtime folders under `.dev/`), `model-cache.ts`, `release.ts` (release builds, packs and publishing, [Releases](#releases)) and `ci-issue.ts` (the issue for a failed nightly run). Each has a `*.test.ts` next to it. Only the journeys need an npm package (Playwright Test); `tsc` (from the root `package.json`) checks their types. |
| `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml` | The pnpm workspace: TypeScript tools for `scripts/` (tsc, Playwright Test for the journeys, never its browsers) and Earful's TS client, one lock file, install scripts off. |
| `justfile` | Every repo task (ADR 0004); it imports each `modules/<module>/justfile`. |
| `.cargo/config.toml` | Cargo settings for every module's workspace: the CPU level whisper.cpp is built for ([Earful's CONTRIBUTING](modules/earful/CONTRIBUTING.md#building-whispercpp)). |
| `.github/` | `CODEOWNERS` (its module section is generated), issue and pull request templates, the workflows in `workflows/` and `dependabot.yml`. |

## Status

The repo is in planning. The first change, `add-repo-foundation`, is under way: the layout with placeholder
crates, the module documents, the `justfile`, the ADR tool, the Nix dev shell, the pre-commit hook and the
checks listed under [Commands](#commands), the [journey runner](#user-journeys) and the model cache are in, and so is CI
(see [CI](#ci)), with the model tests and the release workflows ([Releases](#releases)); nothing has been released
yet.

## Development environment

Everything runs in one Nix environment, the same one CI uses (ADR 0019). `flake.nix` defines it and `flake.lock`
pins it. Pick one of two ways in:

- **Dev container** (leaves your machine untouched): open the repo in its dev container (VS Code "Reopen in
  Container", Codespaces, or `devcontainer up --workspace-folder .`). It installs Nix, builds the environment once
  (`nix develop --command true`) and opens every terminal in `nix develop`. The Nix store is kept in the
  `herdr-voice-nix` volume. On a Linux host, use the `linux-hardware` variant
  (`.devcontainer/linux-hardware/devcontainer.json`), which passes in `/dev/dri` and your PipeWire socket for real
  dictation, and points Vulkan at Nix Mesa's hardware drivers. This variant is not yet verified on real hardware
  (task 3.1b): Vulkan there is untested (NVIDIA's proprietary driver is not covered), and the microphone still needs
  ALSA routed to PipeWire. If your render node belongs to a group the container lacks, add `--group-add=<gid>` as
  its comment says; if `XDG_RUNTIME_DIR` is unset on your host, the PipeWire mount assumes `/run/user/1000`.
- **On the host**: install Nix with flakes enabled, then run `nix develop` in the repo, or `direnv allow` once to
  enter it on `cd` (`.envrc` holds `use flake`). Tools live in the Nix store, not your system. Recipes that start
  Earful or herdr-app keep their files under `.dev/` in the working tree (`$HERDR_VOICE_DEV_DIR`): they run
  through `node scripts/dev.ts env --`, which points `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and
  `XDG_CACHE_HOME` there. `XDG_RUNTIME_DIR` holds sockets, whose paths are limited to 107 bytes, so it is a short
  private folder `/tmp/hv-<hash>` instead. `just dev-clean` stops this working tree's leftover journey sandboxes and removes both.

The shell provides, on every system:

- Rust (from `rust-toolchain.toml`, with rustfmt and clippy), libclang for bindgen (`LIBCLANG_PATH`), cmake and
  pkg-config; the Vulkan headers and loader, and shaderc (`glslc`) for the Vulkan build.
- Node 24 and pnpm; JavaScript tools such as Playwright Test come from the pnpm lock file, never Playwright's
  browsers.
- just, cargo-deny, cargo-vet, cargo-about, gitleaks, zizmor, lefthook and openspec.
- ffmpeg, and uv with the shell's Python (it never downloads one).
- `DO_NOT_TRACK=1` and `HERDR_TELEMETRY=0`, so nothing run from it sends telemetry.

On Linux it also provides ALSA and, for journeys, herdr-app and herdr-core (also as `hc`) at the pinned releases,
Weston, Xwayland, ImageMagick and Mesa's lavapipe, a CPU Vulkan driver whose ICD file is in
`$EARFUL_JOURNEY_VK_ICD`. Journey recipes set `VK_ICD_FILENAMES` to it; outside the linux-hardware container the
shell itself leaves your GPU driver alone. It sets no `LD_LIBRARY_PATH`: what cargo builds finds ALSA and Vulkan
through its RUNPATH.

On macOS (Apple Silicon) the shell has the build and check tools but not ALSA, herdr-app or the journey tools.
User journeys (ADR 0018) need Linux; on macOS and Windows, run them in the dev container.

**Without Nix** (manual setup, not checked in CI): install

- Rust with `rustfmt` and `clippy` through rustup, which reads the version from `rust-toolchain.toml`;
- Node 24 or later (the repo scripts are TypeScript that Node runs directly);
- `just`, and OpenSpec (`npm install -g @fission-ai/openspec`);
- for the checks: pnpm, cargo-deny, cargo-vet, gitleaks and lefthook (each project's install guide);
- for Earful's audio and models, once they land: clang, cmake, pkg-config and the ALSA development headers
  (`libasound2-dev` on Debian and Ubuntu, `alsa-lib-devel` on Fedora).

Then run `just check` as usual.

## Contributor journeys

What a contributor does, start to finish. These are not automated; keep this section current when a step changes.

**First build.** Clone the repo, enter the environment (above), run `just help` to see every task, then `just
check`. It runs every check CI runs and stops at the first failure, naming it; fix that and run it again. When it
is green, open a pull request.

**Pull request checks.** CI runs `just check` in the same environment. A pull request cannot merge while it fails,
while it adds a Proposed ADR, or without a code owner's approval. Typical fixes: generated files out of date
(`just schema-gen`, `just journey-run`), a spec that does not validate, a recipe without a description.

**Releasing.** Earful and the mod are released separately, Earful first (`earful-vX.Y.Z`). The release is built
for every platform and published only if every build passed, with checksums. Then the mod's `earful.lock.json`
is pointed at that release, and CI refuses it if the release or a checksum does not match. Then the mod is tagged
(`herdr-voice-vX.Y.Z`). `just release-dry-run` shows what would be published without publishing. The steps are in
[Releases](#releases).

## How a change is made

1. **Propose.** Every change to behaviour, an interface or the repo's rules starts as an OpenSpec change in
   `openspec/changes/<name>/`: `proposal.md`, `design.md`, spec changes and `tasks.md` (ADR 0001). Fixes that
   change no behaviour need none.
2. **Decide.** A decision that reaches beyond the change gets an ADR (ADR 0000); decisions inside the change go in
   its `design.md`.
3. **Review.** The change is reviewed before work starts. Every review, of a change or a pull request, checks it
   against the Accepted ADRs that apply to the changed files (`just adr-list <path>`), and every finding cites the
   rule it relies on (ADR 0002).
4. **Apply.** The pull requests that implement the change tick its tasks (`- [x]`) as they do them; a change may
   take several. `just check` must pass, the change gets a security review (ADR 0005), and a code owner approves.
5. **Archive.** Once the last task is ticked, `spec-check` fails for that change and names it. A pull request of its
   own then runs `openspec archive <change> --yes`, which moves the change to `openspec/changes/archive/` and folds
   its spec changes into `openspec/specs/`. Do not mix it with other work.

Specs are grouped by module, one folder per module (`openspec/specs/earful/…`, `openspec/specs/herdr-voice/…`,
`openspec/specs/clerical/…`), and `openspec/specs/repo/…` for the whole repo (ADR 0001). OpenSpec is the only planning package; do not add others.

## Commands

Every task is a `just` recipe (ADR 0004). Run `just help` to list them with what they do. Names are noun then
verb (`adr-new`, `schema-check`); `just check` runs every check and names the one that failed. Run `just` from the
repo root: inside a module folder it finds only that module's `justfile`.

`just check` runs the steps in `check_steps` (top of the `justfile`), in this order: `fmt-check`, `lint-check`,
`test` (each module's tests and `script-test`, the tests of the repo scripts), `script-type-check` (`tsc --noEmit`
over `scripts/`), `schema-check`, `client-check`, `compat-check` (Earful's protocol schema and TypeScript client;
see [Earful's CONTRIBUTING](modules/earful/CONTRIBUTING.md#changing-the-protocol)), `cli-check`, `lock-check`,
`spec-check`, `adr-check`, `docs-check`, `module-check`, `mod-protocol-check`, `mod-check`, `journey-check` (the [user journeys](#user-journeys); Linux), `just-check`, `deps-check`, `vet-check`, `secrets-check`,
`suppress-check`, `actions-check`, `release-features-check` and `notices-check`. `mod-protocol-check` comes from the herdr-voice mod (its
[CONTRIBUTING](modules/herdr-voice/CONTRIBUTING.md#commands)); `mod-check` runs `herdr-app check` on every module's `mod/`. A check prints each problem as `file:line: rule: message`; a check that wraps a tool prints
the tool's own report first (`cli-check` prints clerical's list of failures). The Rust checks run on every module
that has a `Cargo.toml` (each is its own Cargo workspace), found by listing `modules/`. A step that cannot run (a
tool the manual setup lacks) is a note locally and a failure in CI (`CI` set), so nothing passes in CI without
running.

- `fmt-check`: rustfmt finds nothing to change; `just fmt` formats in place.
- `lint-check`: clippy over every target and feature with `-D warnings`, so every warning fails.
- `cli-check`: runs clerical, our CLI checker (ADR 0004), against our CLIs with each one's config: clerical itself
  (`modules/clerical/clerical.toml`) and `earful` (`modules/earful/clerical.toml`), which runs with private XDG
  folders under `.dev/cli-check/` and is stopped by the teardown. Its rules and config are in the
  [clerical README](modules/clerical/README.md#rules).
- `lock-check`: every `Cargo.lock`, `pnpm-lock.yaml` and `flake.lock` is tracked by git and matches its manifest
  (builds use them unchanged, ADR 0005); every `package.json` has a `pnpm-lock.yaml` in its folder or above.
  Without Nix (manual setup) it notes that `flake.lock` was not checked. The form of the mod's `earful.lock.json`
  is checked too, offline; `just earful-lock-verify` checks it online against the published release (its
  `SHA256SUMS`, downloads and schema; ADR 0016), and CI runs that when the lock file changes.
- `docs-check`: the root has README, CONTRIBUTING, AGENTS.md and CLAUDE.md, and each module also CODEOWNERS;
  CLAUDE.md holds only `@AGENTS.md`; AGENTS.md links to README, CONTRIBUTING, `docs/adrs/` and `openspec/`;
  links in these files resolve, including `#heading` anchors; `.github/CODEOWNERS` matches what
  `just codeowners-gen` writes.
- `module-check`: no file or symbolic link in a module (other than its Markdown documents) points into another
  module's folder, except the paths that module lists under "Published interface" in its CONTRIBUTING.md; the
  root `justfile` imports every module's `justfile` (just cannot import by glob, so a new module adds its line
  there).
- `mod-check`: `herdr-app check` loads and renders every `modules/<module>/mod/`, headless (`DISPLAY` and
  `WAYLAND_DISPLAY` unset), with its files under `.dev/mod-check/`; a mod that fails to load or render fails.
  It writes `gpui-kit.d.ts` and `jsconfig.json` into the mod folder for your editor; git ignores them.
- `just-check`: every recipe has a doc comment and a group; its name is noun then verb, the verb one of those in
  `verbs` in `scripts/check/just.ts` (a recipe that needs another verb, such as `update` or `serve`, adds it
  there in the same pull request); every `*-check` recipe is in the `check` group and in
  `check_steps`.
- `deps-check`: cargo-deny with [`deny.toml`](deny.toml): no known vulnerability, unmaintained, unsound or yanked
  crate, only licences on the allow-list, crates.io as the only source. Then `pnpm audit` over each
  `pnpm-lock.yaml`; a `package.json` with no lock file fails. While there is no `package.json` it says there is
  nothing to audit.
- `vet-check`: `cargo vet --locked`: every third-party crate has an audit, ours or imported (Mozilla, Google,
  Bytecode Alliance, Embark Studios, ISRG; Earful also Zcash and Ariel OS, from cargo-vet's registry), a trusted
  publisher that the imported sets also trust, or an exemption whose `notes` say why and what was reviewed (empty
  notes fail). The records are in each module's `supply-chain/`. After adding a crate, run `cargo vet` in the
  module: it fetches imported audits and lists what is missing; then `cargo vet certify` it, or add an exemption
  with notes. An audit written by an AI agent starts its `notes` with `AI-agent audit (not a human attestation;
  human review pending).`; a person who reviews it replaces that prefix with `Human-reviewed by @handle on
  <date>.` (`who` stays the original author). A trust entry's notes say whether an imported set trusts that
  publisher for that crate, or whether the trust is our own decision.
- `secrets-check`: gitleaks with [`.gitleaks.toml`](.gitleaks.toml) over every commit and the staged and unstaged
  changes; it names file, line and rule, never the secret. A secret that was committed must be revoked.
- `suppress-check`: every exception gives a reason. Rust uses `#[expect(lint, reason = "…")]`, never `#[allow]`
  (clippy's `allow_attributes` lints); other markers (eslint's disable comments, TypeScript's expect-error and
  ignore comments, gitleaks' allow comment) are followed by a reason (for eslint after `--`); `#[rustfmt::skip]`
  has a `//` comment with the reason on its line or the line above; entries in `deny.toml`'s `ignore`, `skip`,
  `skip-tree` and `deny` lists have `reason = "…"`, and licence `exceptions` a `#` comment.
- `actions-check`: zizmor with its pedantic persona over `.github/workflows/` and `dependabot.yml`, and
  `scripts/check/actions.ts`: every `run:` step is `nix develop -c just <recipe>` (the `required` job may also run
  `exit 1`) and sets no `env:` or `working-directory:`; no step or default sets `shell:`; no workflow or job
  `env:` sets a variable that changes what the shell, just or Nix runs (`BASH_ENV`, `PATH`, `JUST_*`, `LD_*`, ...);
  every `uses:` is an action on the allowlist in `scripts/check/actions.ts`, pinned to a full commit hash with the
  version as a comment (`owner/action@<40 hex> # v1.2.3`), and local actions, images and reusable workflows are
  refused; top-level `permissions:` are read-only. Write workflows in plain block-style YAML (no anchors or
  flow-style steps).
- `release-features-check`: `cargo tree` resolves `earful` with each feature set a release builds (the defaults,
  and the defaults with `vulkan`) and fails when the `test-mode` feature or `hound`, its WAV reader, is in the tree
  (ADR 0018): a release build must refuse a test script. A new release feature set (a new Cargo feature that a
  release build turns on) must be added to `releaseFeatureSets` in `scripts/check/release.ts`, or the check
  does not see it. It also fails when a module's version (Earful's `Cargo.toml`, the mod's `mod.json`) is not
  `0.0.0` and its `CHANGELOG.md` has no non-empty `## <version>` section, the release notes that `release-publish`
  needs.
- `notices-check`: `modules/earful/THIRD-PARTY-NOTICES`, which every Earful tarball carries, is what `just
  notices-gen` writes from `Cargo.lock` and the pinned build tools (cargo-about for the crates, plus whisper.cpp,
  ggml and the runtimes linked in; [Earful's CONTRIBUTING](modules/earful/CONTRIBUTING.md#release-builds)). It
  names the first line that differs; run `just notices-gen` and commit the file.
- After changing a module's `CODEOWNERS`, run `just codeowners-gen`.
- Not in `just check`: `flake-build` (`nix flake check`: the shell, the herdr pins and `packages.earful`, with a
  run of its `version --json`), which CI runs when Nix files, Earful, the `justfile` or
  `ci.yml` change.

**Test locally, not in CI.** Run `just check` and see it pass before every push, including pushes to draft pull
requests. CI is the gate that confirms a change, not the place to find out whether tests pass: a red CI run means
the change was pushed untested, costs everyone a rerun and hides real flakes. When CI fails on something that
passed locally, treat it as a bug to fix (an environment difference or a flaky test), not something to rerun
until green. Model tests (`just model-test`) run locally before a push that touches the paths in
`modules/earful/tests/models/PATHS`.

**Git hooks.** Run `just hook-install` once per clone. Before each push, lefthook runs `just check` (CI's `check`
job) and stops the push if it fails. Do not skip it (`git push --no-verify`, `LEFTHOOK=0`); if the hook itself is
wrong, fix the hook. Before each commit, lefthook
([`lefthook.yml`](lefthook.yml)) runs the fast checks through the same recipes: `fmt-check`, `secrets-check`,
`adr-check`, `docs-check`, `module-check`, `just-check` and `spec-check`. CI runs every check. The hook checks the
working tree, not only what is staged: an unformatted or secret-holding file you have not staged also stops the
commit, and a partly staged file is checked as it is on disk.

A new check is a script in `scripts/check/` with a test that holds a failing example, and a `*-check` recipe
added to `check_steps`. A check that wraps a tool has a test that runs the tool on a deliberately broken
fixture (`scripts/lib/tools.ts` has the helpers).

## CI

The workflows are in `.github/workflows/`. Every job checks out the repo, installs Nix, restores the cached Nix
store and runs one `nix develop -c just <recipe>`; nothing else (ADR 0019, `actions-check`).

- **CI** (`ci.yml`, every pull request and push to `main`): `check` runs `just check`; `flake` runs `just
  flake-build` when `flake.nix`, `flake.lock`, `nix/`, `rust-toolchain.toml`, `modules/earful/`, the `justfile`
  or `ci.yml` changed; `required` fails unless `changes` and `check` succeeded and `flake` succeeded or was
  skipped by its filter. The `main` ruleset requires only `required`, so a new
  job just goes into its `needs:` list.
- **CodeQL** (`codeql.yml`) and **Scorecard** (`scorecard.yml`) report to the Security tab; they do not block a
  merge.
- **Dependabot** (`.github/dependabot.yml`) proposes weekly updates of actions, crates, npm packages (the pnpm
  workspace), `flake.lock` inputs and dev container features, each release at least 7 days old. Security updates, which would skip the wait, are
  not on yet: they need Dependabot alerts and security updates turned on in the repo settings, which the owner
  does.

- **Model tests** (`model-test.yml`): `just model-test` nightly on `main`, on pull requests that touch the paths in
  `modules/earful/tests/models/PATHS` (the workflow repeats them; `actions-check` fails when they differ) and by
  hand. A failed nightly run opens one issue labelled `model-test`, or comments on the open one.
- **Releases** (`earful-release.yml`, `herdr-voice-release.yml`): on release tags, and as dry runs by hand; see
  [Releases](#releases). They restore no cache, so a release never uses files another run wrote.
- **Caches**: the Nix store (`cache-nix-action`) and, in `check`, Cargo's registry and `modules/*/target`
  (`actions/cache`), so whisper.cpp is not rebuilt on every run. The build output is keyed on the `Cargo.lock`
  files, `rust-toolchain.toml`, `flake.lock`, `flake.nix`, `nix/` and `.cargo/config.toml` and restored only on an
  exact match. A run saves a cache only when no cache had its exact key.
- **earful-lock** (`ci.yml`): when `earful.lock.json` changes, `just earful-lock-verify`; `required` needs it.

**Reproducing a CI failure.** The failed step's name says which recipe ran (`Run every check` is `just check`;
its log names the failing step, as in `check failed: docs-check`). Run the same recipe at the same commit in the
dev shell: `nix develop -c just check`, or just that step (`nix develop -c just docs-check`). The dev container or
any Linux machine with Nix gives the same tools, because `flake.lock` pins them. If it passes locally, check that
your tree is clean (`git status`) and that you are at the pull request's commit, since CI tests the merge with
`main`: rebase on `origin/main` and run it again.

**Changing a workflow.** Put new commands in a `just` recipe, never in the workflow. Pin each action to the
commit of a release (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`, and for an annotated tag the commit it
points to) with the version as a comment, grant a job only the permissions it needs with a comment saying why,
and run `just actions-check`.

## User journeys

Each user journey is a Playwright Test file (ADR 0018) in `modules/<module>/tests/journeys/<journey>.journey.ts`;
each test in it is one path. Only Playwright's test runner is used, from the pnpm lock file; never install its
browsers. Journeys run on Linux (on macOS and Windows, in the dev container).

- **Write**: import `test` and `expect` from `scripts/journeys/journey.ts`. Describe each step with
  `journey.you|service|check|outcome|note(id, title, {sub?, branch?}, fn)`: who acts, what is checked, which branch
  is taken. Steps with the same id in different tests are the same step, so give shared steps the same id and
  title, and they must look the same on every path (the reporter compares their screenshots). A `check` or
  `outcome` step must assert what the person sees through `expect(herdr)`: `toShowNote(text)` (an open
  notification whose first line of title or body contains the text), `toShowOverlay(name)`, `toReportNoErrors()`.
  Drive the app with `herdr.do(command, args)`, `click`, `type`, `key`, and read a terminal with
  `herdr.terminalText(id)` or `toShowInTerminal(id, text)`. Before the first step the fixture waits until each
  docked or floated mod accepts `<mod>.journey-ready`, so a mod's command loop must ignore commands it does not
  know.
- **Options**: `test.use({ journeyOptions: { floating, earful, mergeKeys } })` in a journey file. `floating` adds floating
  blocks to the journey layout by node id (a mod with `"place": "none"`); `earful: true` puts Earful's test-mode
  build (`just earful-test-mode-build`, run by `journey-run` and `journey-check`) on the window's PATH and gives
  the sandbox its own XDG folders. A path then starts Earful with its test script through the `earful` fixture,
  `await earful.start({ audio, transcripts, clipboard })` ([Earful's test scripts](modules/earful/CONTRIBUTING.md#test-scripts));
  `earful.writeTone()` writes a synthetic tone to record, and `earful.clipboard()` reads a `{"to": "file"}`
  clipboard. A script without `models` gets the fixture's model catalogue with `base` installed. `earful:
  "installable"` keeps Earful off PATH for setup journeys: `earful.script(...)` writes the script that a service
  the mod starts reads (`EARFUL_TEST_SCRIPT`), and `earful.serveRelease()` serves a release made of the test-mode
  build and the model files on a local server, with a lock file naming it (never a real release).
  `mergeKeys: false` leaves the mods' keys.json out of the sandbox's keys. Mod keys suggested in a mod's `keys.json` are merged into the sandbox's keys.
- **What a mod shows**: `toShowInMod(mod, text)` reads the words a mod records in shared `journey.shown.<mod>`
  (`{shown: [...]}`, matched exactly; a part of a mod as `<mod>/<part>`) when it is in a journey: its layout props
  say so and the window has `HERDR_JOURNEY_SANDBOX=1`, which only the fixture sets. `toShowNoNotes()` checks that
  no herdr-app notification is open. Such a mod holds its timed forms (a check mark,
  a note in the control) until it gets `<mod>.journey-release`, which the step that asserted them sends after its
  screenshot, as for notifications.
- **Notifications**: herdr closes one after 5 s; in journeys it stays open until the step that asserts it with
  `toShowNote` ends, so screenshots do not depend on timing. Assert every notification a path posts.
- **GIFs** caption each frame with its step's number and title (in the font the dev shell pins,
  `EARFUL_JOURNEY_FONT`), so what the person does shows even when the screen looks the same after it.
- **Run**: `just journey-run` runs every journey, each path in a fresh headless herdr-app (the pinned release, the
  module's `mod/` installed, lavapipe) and writes `modules/<module>/docs/journeys/`: `<journey>.html` (the
  storyboard: click a step or branch to follow its paths, ▶ plays a path), `<journey>-<path>.gif`, `<journey>.json`
  (the graph and assertions), one screenshot per step and `index.html`. Commit them with the change.
- **Check**: `just journey-check` runs the journeys into a copy of that output and fails, naming the journey, when
  a journey fails or a file differs: the graph and assertions exactly, screenshots beyond a small per-pixel
  tolerance (`scripts/journeys/lib/output.ts`). journey-run keeps a screenshot within the tolerance as it is, so
  reruns change nothing. It is a step of `just check`, so CI runs it.
- The runner's own sample, a mod with a label and a journey with two paths, is in `scripts/journeys/sample/`.
- The herdr-app sandbox script is vendored from the pinned release with two small fixes
  (`scripts/journeys/sandbox/UPSTREAM.md`); only the `herdr` fixture (`scripts/journeys/lib/herdr.ts`) uses it.
  Each sandbox has a unique name and its own herdr-core session, so a herdr you run yourself is never touched.

**Model tests.** `just model-test` (not in `just check`) fetches the models in
`modules/earful/tests/models/models.json` to `$XDG_CACHE_HOME/earful-test-models` (under `.dev/`), verifying each
SHA-256; a mismatch fails and deletes the download. Then it runs the model tests in `modules/earful/tests/models/`
with a release build. CI runs it nightly and on pull requests that touch the paths in `PATHS` ([CI](#ci)).

## Architecture decision records

- `just adr-new "Title"` starts a record from `docs/adrs/template.md`.
- `just adr-list [path]` lists records (number, status, title), optionally only those that apply to a path;
  `--verbose` adds the other facts and the summary, `--json` gives the same for scripts.
- Authors are the GitHub handles of the people who made the decision, never an agent.
- Rules in a record use MUST, SHOULD and MAY; its **Enforced by** line says which checks or review cover it.
- A record holds the decision only. Test cases, values, names, wording and procedures go in the OpenSpec change
  (ADR 0000, "What stays out of an ADR").
- A narrower record overrides a broader one only by listing it under **Overrides** (ADR 0000).
- A record must be Accepted or Rejected before its pull request can merge; `just adr-check` enforces the format,
  and fails on any Proposed record. Its **Enforced by** line names `review`, `test` or
  `*-check` names, each a `just` recipe or named in backticks in an open task of an OpenSpec change.
- Files use LF line endings (`.gitattributes`); the checks report CRLF files as such.

## Conventions

- **Writing:** plain words, short sentences, no jargon and no filler. This holds for docs, specs, ADRs, UI text
  and error messages.
- **Rules are checks:** a mechanical rule gets a blocking check in the same change, using the strongest tool that
  works (types, then linters, then scripts); judgment calls go to review. Exceptions are inline, with a reason
  (ADR 0002).
- **Security:** no secrets in the repo, logs or test data; standard libraries only for anything security-related;
  add dependencies sparingly, and critical ones only after due diligence (ADR 0005). Report vulnerabilities
  privately, as `SECURITY.md` explains.
- **Modules:** a module uses another only through its published interface (for Earful, the protocol schema and
  generated clients), never its source files; `module-check` enforces it (ADR 0003).
- **Privacy:** tests and fixtures use synthetic audio and text, or recordings whose recording (not only the text)
  is in the public domain or under CC0, with source and licence recorded next to them (for Earful,
  `modules/earful/tests/models/fixtures/SOURCES.md`); never anyone's private voice.
- **References:** Theyisuskill/herdr-voice is a source of ideas only; do not copy its code.

## Releases

Each module is released on its own from this repo, with tags `<module>-vX.Y.Z` (`earful-v0.1.0`, `herdr-voice-v0.1.0`)
(ADR 0003). Only a pushed tag publishes; nothing else creates a release. Every step is a recipe in the `release`
group (`just help`); output goes to `dist/` (git-ignored).

**Try it first.** `just release-dry-run` does everything a release does on this machine's architecture except
publishing (ADR 0004): it builds Earful's variants, packs and runs the tarball, zips the mod and checks both
releases, then prints the files, their checksums and the `gh` commands it would run. A full build takes about
half an hour on 8 cores. The workflows dry-run on both architectures by themselves on a pull request that changes
the release files, and by hand (`gh workflow run earful-release.yml --ref <branch>`, same for
`herdr-voice-release.yml`); run that way they never publish.

**Earful.**

1. Set the version in `modules/earful/Cargo.toml` (`[workspace.package] version`), in a pull request with the
   change log, and merge it. `compat-check` makes sure the protocol version fits the schema changes. The change log
   is [`modules/earful/CHANGELOG.md`](modules/earful/CHANGELOG.md): one `## <version>` section per release (what it
   is, what it contains, platforms, supply-chain audits and any cargo-vet exemptions the release ships with). That
   section is the release's notes: `release-publish` uses it as the text of the GitHub release (the heading must be
   exactly `## <version>`, the text runs to the next `## `), and refuses a real release when the section is
   missing or empty (`release-features-check` in `just check` fails earlier, once the version is not `0.0.0`). It passes
   them to `gh` as a file, `dist/<module>/NOTES.md`; a dry run shows the path. Put the verification steps
   (`sha256sum -c`, `gh attestation verify`) in the section, since the notes are all the release page says.
2. Tag the merge commit and push the tag: `git tag earful-vX.Y.Z && git push origin earful-vX.Y.Z`. A version
   with a pre-release part (`earful-v0.2.0-rc.1`) becomes a pre-release.
3. `earful-release.yml` builds each variant on its architecture (`just earful-release-build <variant>`: x86_64
   baseline, x86-64-v3 and Vulkan; aarch64 baseline and Vulkan), packs one tarball per architecture with `LICENSE`, `THIRD-PARTY-NOTICES` and the README (refusing notices that
   are not current) and runs it on Ubuntu 22.04 (`just earful-release-pack`), and only when all of that passed attests the tarballs and runs
   `just release-publish earful --publish`. That refuses a tag that is not `earful-v` plus the version, writes
   `SHA256SUMS` over the tarballs and `earful.openrpc.json`, creates a draft with every file and then publishes
   it. It refuses a commit that is not on `origin/main`. If a job fails, fix it and run the workflow again for the tag; a draft left behind is replaced.

How the binaries are built for glibc 2.35 with zig, what each may link and how `earful` picks a variant at start
are in `openspec/changes/add-repo-foundation/design.md` (decision 5) and in
[Earful's CONTRIBUTING](modules/earful/CONTRIBUTING.md#release-builds).

**The mod**, after the Earful release it needs:

1. Point `modules/herdr-voice/mod/earful.lock.json` at that release: `version`, `protocol` and, for
   `linux-x86_64` and `linux-aarch64`, the tarball's release URL and its SHA-256 from `SHA256SUMS`. `lock-check`
   fails until all of it matches the published release. Set `version` in `mod/mod.json`; `RECIPE.md` and
   `preview.png` sit in `modules/herdr-voice/` (the zip also gets the root `LICENSE`). Write the release's `## <version>` section in
   [`modules/herdr-voice/CHANGELOG.md`](modules/herdr-voice/CHANGELOG.md), as for Earful: the same rule applies, and the
   file starts with no section, so a mod release is refused until it has one.
2. Merge, then tag and push `herdr-voice-vX.Y.Z`.
3. `herdr-voice-release.yml` runs `just earful-lock-verify` and `just herdr-voice-release-pack` (`mod-check`, then the
   zip), and `just release-publish herdr-voice --publish`, which refuses a mod without `earful.lock.json`,
   `RECIPE.md`, `preview.png` or `LICENSE`.

**Repository settings for releases** (the owner applies them; the agents' tokens cannot): an environment
`release` with no required reviewers and deployment tags limited to `earful-v*` and `herdr-voice-v*`, and a tag
ruleset on `refs/tags/earful-v*` and `refs/tags/herdr-voice-v*` that restricts creation, update and deletion to
repository admins. The exact settings are in `openspec/changes/add-repo-foundation/design.md` (decision 5, owner
checklist).

Anyone can check a download against `SHA256SUMS` (`sha256sum -c SHA256SUMS --ignore-missing`) and its build
provenance (`gh attestation verify <file> -R dafrick/herdr-voice`).
