# Contributing

This guide is for anyone who changes this repo, person or agent. Like every doc here, it holds only what the code,
`just help`, `--help` and the [ADRs](docs/adrs/) don't say ([Writing docs](#writing-docs)). How to use herdr-voice
is in [README.md](README.md).

## Contributor journeys

What a contributor does, start to finish. These are not automated; keep this section current when a step changes.

**First build.** Clone the repo, enter the environment ([below](#development-environment)), run `just help` to see
every task, then `just check`. It runs every check CI runs and stops at the first failure, naming it; fix that and
run it again. When it is green, open a pull request.

**Pull request checks.** CI runs `just pr-check` in the same environment: every check of `just check` but the
journeys, or only the light checks when the change is only docs, plans and records; the journeys it selects run in
six `journey-shard` jobs at once. A pull request cannot merge while it fails,
while it adds a Proposed ADR, or, where it touches a path [`.github/CODEOWNERS`](.github/CODEOWNERS) gives the
owner, without the owner's approval (ADR 0026). Typical fixes: generated files out of date
(`just schema-gen`), a spec that does not validate, a recipe without a description. The `journeys` job's summary lists
the user journeys your change ran, why each ran, and a link to their storyboards.

**Owner's approval.** A pull request that touches a path the owner owns needs their approval of its latest commit:
the `owner-approval` check fails until then, and fails again after a new push. Their review re-runs it; on a pull
request from a fork, or if the check is still red after the approval, re-run `owner-approval` by hand. Known gap:
GitHub matches the check by its name, so a pull request could add a workflow that posts a passing `owner-approval`
of its own; the check stops mistakes, not someone going around it on purpose. Releases are guarded separately: only
the owner can approve the `release` environment.

**Releasing.** Earful first, then the mod that pins it; the steps are in [Releases](#releases).

## How a change is made

1. **Propose.** Every change to behaviour, an interface or the repo's rules starts as an OpenSpec change in
   `openspec/changes/<name>/`: `proposal.md`, `design.md`, spec changes and `tasks.md` (ADR 0001). Fixes that
   change no behaviour need none.
2. **Decide.** A decision that reaches beyond the change gets an ADR (ADR 0000); decisions inside the change go in
   its `design.md`.
3. **Review.** The change is reviewed before work starts. Every review, of a change or a pull request, checks it
   against the Accepted ADRs that apply to the changed files (`just adr-list <path>`), and every finding cites the
   rule it relies on (ADR 0002); new or changed docs are also checked against [Writing docs](#writing-docs).
4. **Apply.** The pull requests that implement the change tick its tasks (`- [x]`) as they do them; a change may
   take several. `just check` must pass, the change gets a security review (ADR 0005) and an independent agent
   review (by an agent that did not write it) with no open findings, and the owner approves it if it touches a
   path [`.github/CODEOWNERS`](.github/CODEOWNERS) gives them (ADR 0026).
   The last task is ticked in the archive pull request, together with `openspec archive <change> --yes`, because
   `spec-check` fails a change whose tasks are all ticked but that is not archived.
5. **Archive.** That pull request of its own ticks the last task and runs `openspec archive <change> --yes`, which
   moves the change to `openspec/changes/archive/` and folds its spec changes into `openspec/specs/`. Do not mix
   it with other work.

Specs are grouped by module (ADR 0001). OpenSpec is the only planning tool; do not add others.

## Releases

Each module is released on its own, with tags `<module>-vX.Y.Z` (ADR 0003). Only a pushed tag publishes. Every step
is a recipe in the `release` group of `just help`; output goes to `dist/`.

**Try it first.** `just release-dry-run` does everything a release does on this machine's architecture except
publishing, and prints the files, checksums and `gh` commands it would run (a full build takes about half an hour on
8 cores). CI dry-runs both releases on a pull request that changes the release files (`required` waits for them),
the release workflows dry-run every night on `main` once it has moved, and by hand (`gh workflow run
earful-release.yml --ref <branch>`, the same for `herdr-voice-release.yml`); run that way they never publish.

**Earful.**

1. Set the version in `modules/earful/Cargo.toml` (`[workspace.package] version`), in a pull request with the
   change log, and merge it. `compat-check` makes sure the protocol version fits the schema changes. The change log
   is [`modules/earful/CHANGELOG.md`](modules/earful/CHANGELOG.md), one section per release headed exactly
   `## <version>`: what it is, what it contains, platforms, supply-chain audits, any cargo-vet exemptions it ships
   with, and the verification steps (`sha256sum -c`, `gh attestation verify` and the gh version it needs). That
   section is the whole text of the GitHub release; a release without one is refused, and `release-features-check`
   fails earlier.
   Changes collect under `## Unreleased` as they merge: rename it to `## <version>` and fill in its `<…>`
   placeholders (such as the tested herdr-app version). A release is refused while `## Unreleased` remains or the
   section's prose (outside code) still holds a `<…>` placeholder.
2. Tag the merge commit and push the tag: `git tag earful-vX.Y.Z && git push origin earful-vX.Y.Z`. A version
   with a pre-release part (`earful-v0.2.0-rc.1`) becomes a pre-release.
3. `earful-release.yml` does the rest: it runs every user journey at the tag first, and publishes only when they
   pass. If a job fails, fix it and run the workflow again for the tag. How the
   builds work: [Earful's CONTRIBUTING](modules/earful/CONTRIBUTING.md#release-builds).

**The mod**, after the Earful release it needs:

1. Point `modules/herdr-voice/mod/earful.lock.json` at that release: `version`, `protocol` and, for `linux-x86_64`
   and `linux-aarch64`, the tarball's URL and its SHA-256 from `SHA256SUMS`. `lock-check` fails until all of it
   matches the published release. Set `version` in `mod/mod.json` and `MOD_VERSION` in `mod/lib/earful.js` (a unit
   test keeps them equal), and turn `## Unreleased` into the release's `## <version>` section in [`modules/herdr-voice/CHANGELOG.md`](modules/herdr-voice/CHANGELOG.md), as for Earful.
2. Merge, then tag and push `herdr-voice-vX.Y.Z`; `herdr-voice-release.yml` does the rest, every user journey
   first, as for Earful. A stable mod release is marked Latest on GitHub; Earful releases and pre-releases never
   are. That matters: the README's installer, `releases/latest/download/install.sh`, is an asset of each mod
   release, written from `modules/herdr-voice/install.sh` with the version, and `just installer-verify` checks the
   published one after the release.

**The gallery**, after the mod release: herdr.dev/mods installs from `gallery/herdr-voice/` on `main`, so that folder
holds only a published release. `just gallery-gen X.Y.Z` writes it from the release's zip; commit it in a pull
request of its own, after the release. It may share a pull request only when that pull request changes the
`gallery` check itself, as #147 did. CI's `gallery` job fails while the folder differs from the published release
its `mods/herdr-voice/mod.json` names. Change the card (`RECIPE.md`, `preview.png`) in `modules/herdr-voice/`; it
reaches the gallery with the next release.

Once the owner has set it up, every publish waits for their approval in the `release` environment (ADR 0026). The
owner sets the repository settings releases and reviews rely on (the `release` environment, the tag ruleset, the
`main` ruleset; agents' tokens cannot); they are listed in `openspec/changes/add-repo-foundation/design.md`
(decision 5). How anyone checks a download, and what the owner does when a bad release ships:
[SECURITY.md](SECURITY.md).

## Development environment

Everything runs in one Nix environment, the same one CI uses (ADR 0019); `nix/shell.nix` says what it holds. Two
ways in:

- **Dev container** (leaves your machine untouched): VS Code "Reopen in Container", Codespaces, or
  `devcontainer up --workspace-folder .`. On a Linux host, the `linux-hardware` variant
  (`.devcontainer/linux-hardware/devcontainer.json`) passes in your GPU and PipeWire for real dictation. It is not
  yet verified on real hardware (task 3.1b): Vulkan there is untested, and the microphone still needs ALSA routed
  to PipeWire. The file's comments cover the render group and `XDG_RUNTIME_DIR`.
- **On the host**: install Nix with flakes, then `nix develop`, or `direnv allow` once (`.envrc` holds `use flake`).

Recipes that start Earful or herdr-app keep their files under `.dev/` in the working tree (sockets: a short folder
in `/tmp`), never in your real config or data folders; `just dev-clean` removes them. They and the tests fail when
they leave a process running or anything in their TMPDIR (`node scripts/dev.ts guard`). User journeys need Linux; on
macOS and Windows, run them in the dev container.

**Without Nix** (not checked in CI; `nix/shell.nix` is the full list), install:

- Rust through rustup, which reads the version from `rust-toolchain.toml`, with `rustfmt` and `clippy`;
- Node 24 or later, `just`, and OpenSpec (`npm install -g @fission-ai/openspec`);
- for the checks: pnpm, cargo-deny, cargo-vet, gitleaks and lefthook;
- for Earful: clang, cmake, pkg-config and the ALSA headers (`libasound2-dev` on Debian and Ubuntu,
  `alsa-lib-devel` on Fedora).

## Commands

Every task is a `just` recipe (ADR 0004). Run `just help` to list them with what they do, and run `just` from the
repo root: inside a module folder it finds only that module's `justfile`. Caveats:

- `just check` runs every check CI runs. A check whose tool is missing is a note locally but a failure in CI.
- Run `just hook-install` once per clone. Before each push the hook runs `just quick-check`, which falls back to
  every check but the journeys when it cannot tell what a change affects; never skip it (`--no-verify`, `LEFTHOOK=0`). Before each
  commit it runs the fast checks on the working tree, not only on what is staged.
- `just model-test` is not in `just check`: run it before pushing a change to the paths in
  `modules/earful/tests/models/PATHS`.
- A new check is a script in `scripts/check/` with a test that holds a failing example, and a `*-check` recipe in
  `check_steps` (top of the `justfile`). It prints each problem as `file:line: rule: message`.
- A check that wraps a tool has a test that runs the tool on a deliberately broken fixture (helpers in
  `scripts/lib/tools.ts`).

**Test locally, not in CI.** See the pre-push hook pass before every push, including to draft pull requests; it
leaves journeys to CI, so run `just journey-run` yourself when you change what a journey shows. A red CI run
means the change was pushed untested. When CI fails on something that passed locally, treat it as a bug (an
environment difference or a flaky test), not something to rerun until green.

**Third-party crates.** After adding one, run `cargo vet` in the module. Which tier of ADR 0020 a crate takes, how an
AI agent's audit is marked until a person approves it, and how an exemption is written are in [Earful's
supply-chain README](modules/earful/supply-chain/README.md).

## CI

Every job in `.github/workflows/` runs one `nix develop -c just <recipe>` and nothing else (ADR 0019); put new
commands in a recipe, never in a workflow. Write workflows in plain block-style YAML (no anchors or flow-style
steps), and give a job only the permissions it needs, with a comment saying why. To pin an action, find the commit of
its release tag with `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` (for an annotated tag, the commit it points
to). The `main` ruleset requires only the `required` job, so a new job goes into its `needs:` list.

**Merging.** Rebase a pull request only when `just rebase-verify <pr>` says so; otherwise its CI result still holds.
This applies once the `main` ruleset no longer requires branches to be up to date; until then GitHub asks for every
rebase. When a workflow fails on `main`, a `main-red` issue is opened for the owner; merge nothing else until `main`
is green again.

**Reproducing a failure.** The failed step names the recipe (`check failed: docs-check`). Run it at the same commit:
`nix develop -c just docs-check`. If it passes, check that your tree is clean and rebase on `origin/main`, since CI
tests the merge with `main`.

## User journeys

How to run them: [the mod's journeys README](modules/herdr-voice/tests/journeys/README.md). How to write one, and
the runner's traps: [`scripts/journeys/README.md`](scripts/journeys/README.md).

Storyboards are built, never committed (ADR 0021): a local run writes them to `.dev/journeys/storyboards/`, a pull
request's `journeys` job uploads them as its `storyboards` artifact, and `journeys.yml` publishes main's every night to
the repository's GitHub Pages site, the reference to compare a change with.

## Architecture decision records

What gets a record, its format and its statuses are in
[ADR 0000](docs/adrs/0000-record-architecture-decisions.md). `just adr-new "Title"` starts one and prints the
next steps; `just adr-list <path>` shows which records apply to a file. A Proposed record lives in `docs/adrs/`
while its pull request is discussed: the git hooks let it through (`adr-check --allow-proposed`), and `just check`
and CI fail on it until it is Accepted or Rejected.

## Writing docs

- Docs hold only what the code, `just help`, `--help` and the ADRs don't already tell you. Point to those instead
  of restating them.
- A README leads with what the thing is and a demo, then how to install and use it, then the details. It doesn't
  list every command: it points to `<tool> help` and shows a few key commands as examples.
- A doc about one part of the code lives next to that code (as `scripts/journeys/README.md` does).
- Keep docs short, so a code change rarely needs a docs change.

## Conventions

- **Writing:** plain words, short sentences, no jargon and no filler. This holds for docs, specs, ADRs, UI text
  and error messages. How to write docs: [Writing docs](#writing-docs).
- **Rules are checks:** a mechanical rule gets a blocking check in the same change, using the strongest tool that
  works (types, then linters, then scripts); judgment calls go to review. Exceptions are inline, with a reason
  (ADR 0002).
- **Security:** no secrets in the repo, logs or test data; standard libraries only for anything security-related;
  add dependencies sparingly, and critical ones only after due diligence (ADR 0005). Report vulnerabilities
  privately, as [SECURITY.md](SECURITY.md) explains.
- **Modules:** a module uses another only through its published interface (for Earful, the protocol schema and
  generated clients), never its source files; `module-check` enforces it (ADR 0003).
- **Privacy:** tests and fixtures use synthetic audio and text, or recordings whose recording (not only the text)
  is in the public domain or under CC0, with source and licence recorded next to them (for Earful,
  `modules/earful/tests/models/fixtures/SOURCES.md`); never anyone's private voice.
- **References:** Theyisuskill/herdr-voice is a source of ideas only; do not copy its code.
