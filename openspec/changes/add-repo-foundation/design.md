# Design

## Decisions

### 1. Nix flake as the source of tools
`flake.nix` pins nixpkgs and a Rust toolchain (via `rust-overlay`) and provides `devShells.default`
(rustc, cargo, clippy, rustfmt, clang/libclang for bindgen, cmake for whisper.cpp, alsa-lib, pkg-config, Vulkan
headers/loader/shaderc, Node 24 (also for the repo scripts, 2c), pnpm, just, cargo-deny, cargo-vet, cargo-about, gitleaks, zizmor, lefthook, openspec, ffmpeg,
Weston, Xwayland, ImageMagick, uv, Mesa, the pinned herdr-app and herdr-core) and `packages.earful`. CI runs nothing
outside it (2i). direnv users get `use flake`. The manual path is written in `CONTRIBUTING.md` (rustup + distro
packages) and checked occasionally, not in CI.

Pins and choices (PR 1b, 2026-12-16):
- nixpkgs `nixos-26.11` (stable; Dependabot's `nix` ecosystem moves it, 2b). Tool versions are nixpkgs': just 1.59.0,
  cargo-deny 0.21.0, cargo-vet 0.10.4, cargo-about 0.9.0, gitleaks 8.30.1, zizmor 1.33.1, lefthook 2.2.3, openspec 2.0.0, Node
  24.22.3, pnpm 12.9.0, Weston 16.0.0, Mesa 26.3.2. They trail the newest releases slightly (cargo-deny 0.22,
  lefthook 2.3); we take nixpkgs' rather than overriding, so the binary cache covers them. openspec is in nixpkgs, so
  no pnpm pin is needed. Playwright Test comes from the pnpm lock file, not the shell.
- Rust 1.100.1 in `rust-toolchain.toml` (rustfmt, clippy, rust-src; profile minimal), read by rust-overlay's
  `fromRustupToolchainFile`, so rustup on the manual path uses the same file.
- herdr-app 0.1.21 and herdr-core 0.1.23 in `nix/herdr.nix`, from releases.herdr.dev for x86_64-linux and
  aarch64-linux, hashes from each release's `manifest.json` (unsigned). herdr-app is patched with autoPatchelfHook,
  with what it dlopens (Vulkan, EGL, Wayland, X11, fonts; each library's `lib` output) in its RUNPATH, and linked
  into `bin/` without a wrapper, so no `LD_LIBRARY_PATH` reaches the programs it starts; herdr-core is static.
  We add the `hc` symlink the core tarball lacks. `nix flake check` builds both and the shell.
- Systems: x86_64-linux and aarch64-linux are complete; aarch64-darwin evaluates a shell without ALSA, herdr and the
  journey tools.
- The shell leaves `VK_ICD_FILENAMES` alone (except in the linux-hardware container, below): it exports lavapipe's
  ICD as `EARFUL_JOURNEY_VK_ICD` for journey recipes, so a real GPU stays in use otherwise. It sets no
  `LD_LIBRARY_PATH`: the linker wrapper writes a RUNPATH to alsa-lib and vulkan-loader into binaries cargo builds
  here. It sets `UV_PYTHON_DOWNLOADS=never` with the shell's Python, because downloaded Pythons do not run on NixOS;
  `DO_NOT_TRACK=1`, `HERDR_TELEMETRY=0`, `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`; and `HERDR_VOICE_DEV_DIR`
  (`<root>/.dev`) for the XDG redirection of 2i.
- `herdr-app check` writes to `$XDG_DATA_HOME/gpui-shell` and writes `gpui-kit.d.ts` and `jsconfig.json` into the
  checked folder. So `mod-check` runs it with the XDG folders of 2i under `$HERDR_VOICE_DEV_DIR` (e.g.
  `XDG_DATA_HOME=$HERDR_VOICE_DEV_DIR/share`) and with `DISPLAY` and `WAYLAND_DISPLAY` unset, and the root
  `.gitignore` ignores those two files in `modules/herdr-voice/mod/`.
- Dev container base `mcr.microsoft.com/devcontainers/base:3.0.14-ubuntu24.04` and the
  `ghcr.io/devcontainers/features/nix` feature (1.4.1), both pinned by digest, installing Nix 2.34.9 (ADR 0005).
  The linux-hardware variant sets `EARFUL_VK_USE_NIX_MESA=1`, and the shell then sets `VK_ICD_FILENAMES` to Nix
  Mesa's hardware drivers (not lavapipe), because the Ubuntu base has none; NVIDIA's proprietary driver is not
  covered. Its PipeWire mount falls back to `/run/user/1000` when the host has no `XDG_RUNTIME_DIR`.
- Open for 3.1b: Vulkan and the microphone in the linux-hardware container are untested. Earful records through
  ALSA, so there ALSA needs PipeWire's ALSA plugin and config to reach the passed-in socket (from the shell, set
  only by the recipe), or `--device=/dev/snd`.

### 2. `just` as the single entry point (ADR 0004)
The root `justfile` imports each module's `justfile` (`modules/*/justfile`). just cannot import by glob, so the
root lists one `import` line per module and `module-check` fails when a module's `justfile` is not imported.
`help` is the first recipe, so `just` alone runs it; it runs `just --list --unsorted`. Recipes run from the repo
root; module recipes use `source_directory()` so they also work from the module's folder. Every recipe has a doc comment and a `[group(...)]`:

| Group | Recipes |
|---|---|
| `help` | `help` |
| `dev` | `fmt`, `test`, `hook-install` (the pre-push and pre-commit hooks, 2c), `schema-gen` (schema and TS client), `journey-run`, `model-test`, `dev-clean` (2i) |
| `adr` | `adr-new`, `adr-list`, `adr-check` |
| `check` | `check` (all below, in this order), `fmt-check`, `lint-check` (clippy `-D warnings`), `test`, `schema-check`, `client-check`, `compat-check`, `cli-check` (our CLI checker, 2d), `mod-check` (`herdr-app check modules/herdr-voice/mod`), `lock-check`, `spec-check` (`openspec validate --all --strict`), `adr-check`, `docs-check`, `module-check`, `journey-check`, `just-check`, `deps-check`, `vet-check`, `secrets-check`, `actions-check`, `suppress-check` |
| `release` | `release-dry-run` |

`adr-check` is in both `adr` and `check`; just allows several groups per recipe. Each step
prints its name; the first failure stops the run with that name. `just-check` fails on a recipe without a doc
comment or a name that is not noun-verb (except `help`, `check`, `test`, `fmt`).

Git exports `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_PREFIX`, `GIT_CONFIG_PARAMETERS` and more to a hook, and a child process that
inherits them works on this repository instead of its own folder (a test's fixture `git init` committed to the real
branch; herdr in a journey showed the real branch). Every hook command therefore starts with `scripts/hook-env`, which
unsets every `GIT_*` variable, so every recipe runs clean. The repo scripts do the same for what they start: `run`,
`dev.ts env` and every fixture use `cleanGitEnv()` (all `GIT_*` dropped), so a `GIT_DIR` exported by a user is as harmless as
one from a hook. `hook.test.ts` checks each hook command uses the wrapper, that the wrapper unsets every `GIT_*`
variable, that a recipe run by a real hook sees none, and that the whole `scripts/**/*.test.ts` suite, run under an exported
`GIT_DIR`, leaves that repository's refs, tags and config unchanged.

As built (PR 1b): `check` runs the recipes listed in the `check_steps` variable, so `just-check` can also fail on a
`*-check` recipe outside the `check` group or missing from `check_steps`, and on a step that is not a recipe. A
name is noun-verb when its last word is one of a short list of verbs in `scripts/check/just.ts` (`check`, `test`,
`new`, `list`, `gen`, `build`, `run`, `clean`, `dry-run`, `install`); a new verb is added there in review. Every
recipe also needs a group. The Rust checks (`fmt-check`, `lint-check`, `lock-check`, `deps-check`, `vet-check`,
the Rust part of `suppress-check`) run on each module with a `Cargo.toml` (there is no root workspace, so each is
its own), found by listing `modules/`, from that module's folder. A step that cannot run here (a tool missing on
the manual path) is a note locally and a failure when `CI` is set. `lock-check` also requires every lock file to
be tracked by git and every `package.json` to have a `pnpm-lock.yaml` in its folder or above. Tool-based checks are thin scripts in `scripts/check/` that run the tool and
print its report, then `file: rule: message` lines; their tests run the tool on a broken fixture, offline (a
vendored fake crates.io crate, a local RustSec database, a fake npm registry on loopback).

### 2c. Pre-commit hooks and suppressions (ADR 0002)
`lefthook` (in the dev shell) installs a pre-push hook that runs the full `just check` (CI confirms, it is not where
tests are first run) and a pre-commit hook that runs the fast checks through the same `just` recipes CI uses:
`fmt-check`, `secrets-check`, `adr-check`, `docs-check`, `module-check`, `just-check`, `spec-check`. CI runs every
check. No check only warns: clippy runs with `-D warnings`, and every tool is set to fail, not warn.

`suppress-check` makes sure every exception has a reason: clippy's `allow_attributes` and
`allow_attributes_without_reason` lints (so Rust uses `#[expect(…, reason = "…")]`), and a small script for the
other tools' inline markers (`gitleaks:allow`, `eslint-disable`, `// @ts-expect-error`), which must be followed by
a reason.

Custom checks, used only where no tool can express a rule (ADR 0002), are small scripts in `scripts/check/`. Each
has a test with a failing example. `spec-check` is one: after `openspec validate`, it fails on an open change whose
`tasks.md` has tasks and all are ticked, naming the change and telling the contributor to archive it in its own pull
request (`scripts/check/spec.ts`).

The repo scripts (the checks, the ADR tool) are TypeScript that Node 24 runs directly
through type stripping: no build step and no npm dependencies, only Node's standard library. They therefore use
only erasable syntax (no `enum`, no parameter properties) and import with `.ts` extensions. Tests use
`node --test` (`just script-test`, part of `just test`); each check's test builds a small repo tree in a temporary
folder and breaks one rule at a time. Each problem is printed as `file:line: rule: message`. The type check
(`tsc --noEmit`) is `script-type-check` (design 4).

As built (PR 1b): lefthook comes from the dev shell and `just hook-install` installs the hook once per clone; the
hook runs the seven recipes above and a failing one stops the commit. `lint-check` and `suppress-check` pass
clippy `-D clippy::allow_attributes -D clippy::allow_attributes_without_reason` on the command line, so they apply
to every module without a setting in each `Cargo.toml`. The marker script skips Markdown, which only describes
markers, and requires a reason after each marker (after `--` for eslint). The type check came with PR 4: a root
`package.json` with `typescript` and `@types/node` as development dependencies in the pnpm lock file, installed
with scripts off (design 4).

### 2a. `adr-list` output
`just adr-list [path] [--verbose]` reads only the top of each file (title and the fact lines, then the summary
when verbose).

- Default: one line per record, `NNNN  Status  Title`, aligned, oldest first. Superseded records show their
  successor (`Superseded by 0021`).
- `--verbose`: a block per record with number, title and every fact line (status, date, authors, scope, change,
  supersedes, overrides, enforced by), then the summary sentence.
- `[path]`: only records whose scope glob covers the path.
- `--json`: the same fields as `--verbose`, for scripts and agents.

`adr-check` reads the same top of each file and the rest of it for sections and links. Choices it makes:

- An **Enforced by** line names `review`, `test` or checks whose names end in `-check` (ADR 0004), each in
  backticks except `review`. A check is valid when it is a `just` recipe (`just --summary`) or is planned: it
  appears in backticks in an unchecked task (`- [ ]`) of an open change's `tasks.md` in `openspec/changes/` (not
  `archive/`). Any other name fails, and so does a planned check whose task is ticked before its recipe exists.
- The summary must be one sentence; an empty one fails. Dates must be real calendar dates.
- A record saved with CRLF line endings gets one `adr.line-endings` problem and no others; `.gitattributes` keeps
  LF in the repo.
- Authors are `@handle` with GitHub's handle syntax; `[bot]` accounts and a short list of known agent names
  (`@claude`, `@copilot`, …) fail.
- Overrides: the overridden record's scope must cover every glob of the overriding one and not the other way round,
  judged by path prefix (`**` covers everything, `modules/**` covers `modules/earful/**`).
- A scope glob must match at least one file in the working tree (`.git`, `target`, `node_modules`, `.dev` skipped).

Links, in `adr-check` and `docs-check` alike: inline links and reference definitions (`[ref]: target`) are
checked; URLs are not. A local target must exist; a `#heading` anchor on a Markdown target (or on the same file)
must match one of its headings by GitHub's rules (lower case, punctuation dropped, spaces to hyphens, `-1`, `-2`
for repeats). A malformed `%`-escape is a broken link.

### 2d. CLI checker: clerical (ADR 0004)
A standalone crate in `modules/clerical/`, outside the Earful workspace, with its own
`Cargo.toml`, README and licence, and no dependency on Earful or other repo code, so it can move to its own repo.

- Usage: `clerical check --config <file> -- <command…>`. The config lists the subcommands it may run (only
  read-only ones, or ones safe with `--dry-run`) and turns rules off, each with a `reason`.
- The config MAY name a `teardown` command that runs after the checks (for Earful: `earful service stop --now`).
  A rule fails when a read-only command leaves a process running after teardown.
- Each rule has an ID (`out.stdout-data`, `exit.unknown-flag`, …), a level and a source link (clig.dev section,
  AXI principle, or ADR 0004). Rules left on block; there are no warnings.
- It runs the command without a terminal and, through a pseudo-terminal, with one. First rules: no prompt (stdin
  is an open, empty pipe or the pseudo-terminal; any run that does not end before the timeout fails), exit 2 on
  an unknown flag, `--json` is valid JSON, TOON output parses, data on stdout and nothing but messages on
  stderr, a structured error on failure, no ANSI codes without a terminal or with `NO_COLOR`, `--help` on every
  listed subcommand with an example, a home view on a bare run, "0 results" for an empty list (given a fixture
  command in the config). Lists show a few fields by default with `--fields` for more, truncate long text with
  its size and a `--full` option, and include totals.
- Output follows ADR 0004 itself; `clerical` is checked by `clerical` in its own tests.
- Each rule has a passing and a failing fixture CLI in its tests.

### 2e. Module context (ADR 0001, ADR 0003)
`openspec/config.yaml` holds only whole-repo context. Context that moved out of it goes into the module documents
created in task 1.4, as rules in `CONTRIBUTING.md` with a pointer from `AGENTS.md`:

- `modules/earful/`: the protocol has its own semantic version (ADR 0010). Transcription runs locally with Whisper; audio
  never leaves the machine and is never stored. Text leaves only through a remote cleanup provider the person
  explicitly turned on. Text reaches herdr terminals only through herdr-core's documented API, never `hc send` or
  `terminal.send`.
- `modules/herdr-voice/`: the mod is JavaScript on gpui-kit: no DOM, HTML/CSS, Node APIs or `setTimeout`. The installed
  `herdr.d.ts` and `gpui-kit.d.ts` are the API truth; every mod change passes `herdr-app check`.

### 2f. Modules and code owners (ADR 0003, ADR 0026)
- A module is a folder directly in `modules/`; scripts find them with a glob, never a list.
- `module-check` fails when a module's source, manifest (`Cargo.toml` path dependencies, `package.json`) or build
  file points into another module's folder. Using Earful's schema or generated TypeScript client is allowed only
  through their published paths (`modules/earful/schema/`, `modules/earful/clients/ts/`), listed in Earful's
  `CONTRIBUTING.md` as its interface.
- Code owners: `.github/CODEOWNERS` only, naming the owner for `/gallery/`, `/.github/`,
  `/modules/**/supply-chain/`, `/scripts/check/vet.ts`, `/deny.toml`, `/.gitleaks.toml`, `/.gitleaksignore`,
  `/lefthook.yml`, `/pnpm-workspace.yaml`, `/.npmrc` and `/.cargo/config.toml`, with no default owner (ADR 0026,
  `narrow-code-owners`, which removed the module `CODEOWNERS` files and `just codeowners-gen`). `docs-check` fails
  on a module `CODEOWNERS` and on a default owner.
- `module-check` reads a module's published paths from the backticked items under "Published interface" in its
  `CONTRIBUTING.md`. It scans every file in a module except Markdown documents, and fails on a symbolic link in a
  module that points into another module outside its published paths.

### 2g. Journey runner (ADR 0018)
- `scripts/journeys/` (shared, not a module): the Playwright config, the `journey` step helper, the `herdr` fixture
  and the reporter. Modules keep their journeys in `modules/<module>/tests/journeys/`.
- `journey` helper: `journey.you|service|check|outcome|note(id, title, {sub?, branch?}, fn)` wraps `test.step`,
  records the step id, kind and branch as annotations, and attaches a screenshot after `fn`.
- `herdr` fixture: starts the sandbox from the pinned herdr-app release (`HERDR_APP_BIN`, the sandbox script from
  the same tag), installs the mod under test, starts Earful built with `test-mode` and the journey's script, and
  exposes `do`, `click`, `type`, `key`, `status`, `shot` and `expect(herdr).toShowNote(…)`. One sandbox per worker.
- Reporter: merges each journey's tests by step id into a graph (a step reached by different branches is one node
  with several incoming edges), lays it out left to right, and writes `docs/journeys/<journey>.html` (inline
  screenshots, click a branch to follow it, play a path), `<journey>-<path>.gif` (ffmpeg, about 1 s a step) and
  `index.html`. Output is deterministic: fixed sandbox size, fonts from the dev shell, no timestamps.
- `journey-check`: runs the journeys and compares the graph and assertions exactly, and screenshots within a small
  per-pixel tolerance, with the checked-in output.

As built (PR 1d, 2026-12-16):
- Playwright Test 1.65.2 from a root `package.json` and `pnpm-lock.yaml` (`pnpm-workspace.yaml` sets
  `ignoreScripts`); `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, no browser is ever installed. Config, helper, fixture and
  reporter are `scripts/journeys/{playwright.config.ts,journey.ts,lib/herdr.ts,reporter.ts}`; pure parts (graph
  merge and layout, storyboard HTML, output writer) are in `scripts/journeys/lib/` with `node --test` tests. One
  Playwright project per module with `tests/journeys/` (its mod is `modules/<module>/mod/`, installed under the
  module's name), plus the runner's sample in `scripts/journeys/sample/` (a mod with a label, a journey with two
  paths that differ by a `do` command; its output is committed and checked like a module's). Journey files are
  `*.journey.ts`, so `script-test` does not pick them up.
- Sandbox: `scripts/sandbox` and `sandbox-input.py` from herdr-app tag v0.1.21 (commit 4e6c8b3), Apache-2.0 notice
  kept, with three marked patches recorded in `scripts/journeys/sandbox/UPSTREAM.md`: skip `cargo build` when
  `HERDR_APP_BIN` is set; fix `ours`, where `grep -q` under `pipefail` let SIGPIPE report a live window as dead
  (about one start in three under Playwright, and `down` then leaked it); and decide that a starting window died
  from whether its pid still runs, not from `ours`, whose `/proc/<pid>/environ` lacks `HERDR_APP_HOME` until the
  child has exec'd (the first start on a fresh CI runner failed this way in two CI runs soon after the merge). A failed start
  or path prints the window's state and the end of its and Weston's logs to the CI log. Under heavy load a second
  flake showed: the first screenshot missed the mod, which herdr docks after the layout switch. The fixture now
  waits until each docked mod accepts the probe `<mod>.journey-ready` (mod commands reach shown copies only), and a
  screenshot counts as settled after three identical shots in a row, not two.
  The same missing mod made the first shot of a shared step differ between paths ("step looks different in path
  …"). Any screenshot difference, between paths or against the committed one, now prints how many pixels differ
  and the box around them, and saves both shots and a diff image (changes in red) to `.dev/journeys/failures/`. `uv-constraints.txt` pins python-xlib.
- Fixture: each test gets a fresh sandbox (not one per worker: paths must start from the same state), named
  `hvj-<random>`, with `HERDR_APP_BIN`/`HERDR_CORE_DIRS` from the flake, `HERDR_RELEASES_URL` dead,
  `HERDR_APP_NO_UPDATE=1`, `DO_NOT_TRACK=1`, `HERDR_TELEMETRY=0`, `VK_ICD_FILENAMES=$EARFUL_JOURNEY_VK_ICD` and its
  own `HERDR_APP_SANDBOX_USER_HOME`. Before `up` it copies the mods into the sandbox home and seeds `shared.json`
  (welcome done), `settings.json` (light, updates and sounds off) and `update-notes.json`; after `up` it switches to
  a `journey` layout, herdr's `main` with `"toast": "journey-toast"`: herdr's own toast, drawn unchanged, that also
  records the shown notification in shared state, which `toShowNote` reads. herdr closes a notification after 5 s,
  which would make screenshots depend on timing, so journey-toast holds each one open: when herdr closes it, it
  posts it again with `timeout: null` (herdr's "keep until dismissed"). The step that asserts a note with
  `toShowNote` releases it after its screenshot (`journey-toast.release-<id>`), so every screenshot shows the notes
  posted and not yet asserted, whatever the timing; checked with a 7 s pause between posting and asserting.
  `toShowNote` matches the visible text (the first line of title or body, which the stock toast shows; it cuts a
  long line with "…", which only the screenshot shows) and needs one open journey-toast overlay per recorded note,
  so a stale record does not count. Teardown runs `down`, then stops any
  process still carrying the sandbox's `HERDR_APP_HOME` or `HC_SESSION` (the core can outlive `hc server stop`) and
  deletes the folder. If installing the mods fails, the half-made sandbox folder is deleted. The sandbox folder holds
  `hv-owner`, the dev folder of the working tree that started it, so `dev-clean` stops only its own. Mod commands are retried until the mod has loaded. Matchers: `toShowNote`, `toShowOverlay`,
  `toReportNoErrors`; each records what it asserted on the step. A `check` or `outcome` step that asserts nothing
  fails. Starting Earful in test mode is left to `add-voice-dictation` (TODO in `journey.ts`).
- Screenshots: `sandbox shot` (1100 px wide) repeated until three in a row are identical. herdr-app embeds its fonts:
  output was identical with an empty fontconfig, so no font pin is needed. Locally, reruns are pixel-identical.
  Tolerance: a pixel differs when a channel differs by more than 4% (about 10 of 255); at most 0.01% of pixels may (a changed word
  of 12 px text is about 230). Counted from raw RGB, not `magick compare -metric AE`, which in ImageMagick 7.1.2
  averages channels and undercounts.
- Output per journey: `<journey>.json` (graph, checks), `<journey>.html`, `<journey>/<step>.png` (each step's shot
  from the first path, by name, that takes it; the reporter fails when another path's shot of that step is not
  within tolerance of it), `<journey>-<path>.gif` (ffmpeg, 1 s a frame, 880 px, bitexact,
  built from the committed shots) and `index.html`; other files there are deleted. The reporter writes only when
  every test passed and `run.ts` asked (`JOURNEY_WRITE=1`). `journey-check` copies the committed output to
  `.dev/journey-check/`, runs the same writer there (which keeps shots within tolerance) and compares bytes, naming
  each differing file's journey. Verified: a changed step title, a changed mod message (the journey fails at that
  step), a visual-only change and a missing file each fail; a dozen reruns all passed, and ten in a row with every
  CPU busy (stress-ng on all 8 cores).
- `journey-check` is a step of `just check`, after `module-check`; it passed in CI on the ubuntu-24.04 runner
  (Weston headless, lavapipe) on this pull request.

### 2h. Model tests (`add-voice-dictation` design 16)
- `just model-test` builds Earful with the real backend and runs `modules/earful/tests/models/`. Models come from
  the catalogue with their checksums into `$XDG_CACHE_HOME/earful-test-models`, which CI caches.
- As built (PR 1d): `just model-test` runs `scripts/model-cache.ts fetch modules/earful/tests/models/models.json`
  (name, immutable Hugging Face URL at a pinned revision, SHA-256, size; `ggml-tiny.en.bin` for now) through
  `dev.ts`, so the cache is `.dev/cache/earful-test-models`. A download goes to `.partial` and is renamed only when
  its checksum matches; a mismatch fails, naming both checksums, and deletes it; a cached file that no longer
  matches is fetched again. Building Earful with the real backend and running the tests is a TODO for
  `add-voice-dictation`. `modules/earful/tests/models/PATHS` holds the path filter for the workflow.
- Workflow `model-test.yml`: nightly on `main`, on pull requests touching the paths listed in
  `modules/earful/tests/models/PATHS`, and `workflow_dispatch`. A nightly failure opens or updates one issue
  labelled `model-test`.
- As built (PR 1e): `just model-test` now also runs the model tests (`EARFUL_MODEL_TEST=1 cargo test --release
  --test model-tiny`, through `dev.ts`), so the model lands in `.dev/cache/earful-test-models`, which the workflow
  caches (`actions/cache`, keyed on `models.json` and the test files). The workflow's `on.pull_request.paths`
  repeats `PATHS`, since GitHub reads no file there; `actions-check` fails when they differ. The schedule is
  03:17 UTC. Job `report` runs only when a scheduled run failed, with `issues: write`, and runs `just
  model-failure-report` (`scripts/ci-issue.ts`): it creates the `model-test` label if needed and comments on the
  open issue with that label, or opens one, linking the run.

### 2i. One environment (ADR 0019)
- Every workflow job: checkout, install Nix (pinned action), restore the Nix store and model caches, then one
  `nix develop -c just <recipe>`. `actions-check` adds a rule (a small script next to zizmor) that fails on any
  other `run:` step.
- `.devcontainer/devcontainer.json`: a Nix base image, `postCreateCommand: nix develop -c true`, and the shell
  entering `nix develop`; no tools of its own. A second config, `.devcontainer/linux-hardware/`, adds `/dev/dri`
  and the host's PipeWire socket for real dictation on Linux hosts; macOS and Windows use the plain one.
- Host use: recipes that start Earful or herdr-app (`earful-run`, journeys, model tests) set `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` and `XDG_RUNTIME_DIR` to folders under `.dev/` in the
  working tree (git-ignored), so nothing lands in the person's real folders; `just dev-clean` removes them.
- As built (PR 1d): recipes run such programs through `node scripts/dev.ts env -- <cmd>`. `XDG_RUNTIME_DIR` is not
  under `.dev/` but `/tmp/hv-<sha256 of the dev folder, 12 hex>` (0700, checked to be ours and not a link): Unix
  socket paths are limited to 107 bytes, and herdr-core's socket under `.dev/` in this checkout was 112. Not
  `$TMPDIR`, which `nix develop` changes on every start. `just dev-clean` stops this working tree's leftover `hvj-*` sandboxes (by `hv-owner`, checking
  that a stale `xpid` is really that sandbox's Weston before `down` kills it) and removes `.dev/` and the runtime
  folder. Verified for the journeys: a run with `HOME` set to an empty folder left it empty; the real herdr-core on the
  machine kept running throughout. `pnpm install` still uses pnpm's store in the person's data folder, like cargo's
  registry: a package cache, not runtime files. The `earful-run` check of task 3.1d waits for `earful-run`.

### 2j. CI workflows (PR 1c, 2026-12-16)
- `ci.yml` on pull requests and pushes to `main`: `check` runs `nix develop -c just check`; `flake` runs `just
  flake-build` (`nix flake check`) only when `dorny/paths-filter` (job `changes`) sees changes to `flake.nix`,
  `flake.lock`, `nix/`, `rust-toolchain.toml`, `modules/earful/`, `justfile` or `ci.yml`; `required` has `if:
  always()`, needs every other job and fails unless `changes` and `check` succeeded and `flake` succeeded or was
  skipped because the filter matched nothing. Only
  `required` is in the ruleset (3a), so new jobs only join its `needs:`.
- Nix: `cachix/install-nix-action`, then `nix-community/cache-nix-action` keyed on the hash of `flake.lock`,
  `flake.nix`, `nix/**` and `rust-toolchain.toml`, restoring the newest store with the same prefix on a miss;
  `check` saves, the other jobs only restore. The dev shell's closure is about 5 GB. No Cachix. The `check` job
  checks out the full history with tags: `compat-check` needs the last `earful-v*` release tag and
  `secrets-check` scans every commit.
- `actions-check` = zizmor `--persona pedantic --offline` (offline so it gives the same result with and without a
  token; the online audits are left to CodeQL's actions queries) plus `scripts/check/actions.ts`: each `run:` is
  `nix develop -c just <recipe> [args]`; the `required` job may also run `exit 1`, which is all it needs to fail,
  so it skips checkout and Nix; no `shell:` or `working-directory:` on a step or in `defaults.run`; no `env:` on a
  `run:` step (the allowlist is empty) and no workflow or job `env:` that sets `BASH_ENV`, `ENV`, `PATH`, `JUST_*`,
  `LD_*`, `NIX_CONFIG` and similar, since each could make the allowed command run something else; each `uses:` is
  an action from the script's allowlist (checkout, install-nix-action, cache-nix-action, paths-filter,
  codeql-action init/analyze/upload-sarif, scorecard-action) as `owner/repo@<40 hex> # vX`, and local `./`
  actions, reusable workflows and `docker://` images are refused, because their commands are out of the check's
  sight; top-level `permissions:` only `read` or `none`. The script reads block-style YAML with its own small reader
  (`scripts/lib/yaml.ts`) and refuses anchors, aliases, tags and flow-style steps rather than misread them.
- Every workflow: top-level `permissions: contents: read`, job-level grants with a comment, `persist-credentials:
  false`, a concurrency group (pull requests cancel superseded runs; `main` and scheduled runs do not), timeouts.
- Pins: checkout v7.0.1, install-nix-action v32.1.1, cache-nix-action v7.0.2, paths-filter v4.0.3, codeql-action
  v4.39.5 (the newest older than a week), scorecard-action v2.6.0.
- Not yet: the dev container check (3.1b), `model-test.yml` (3.1c), host isolation (3.1d), herdr-app in CI (3.2),
  aarch64 and macOS runners.
- Cargo cache (PR 1e): after whisper.cpp landed, `check` grew from about 2 to over 6 minutes, most of it building
  whisper.cpp twice (with and without Vulkan shaders). `check` restores `~/.cargo/registry/{index,cache}` and
  `modules/*/target` (without `*/incremental`) with `actions/cache/restore`, keyed on `modules/*/Cargo.lock`,
  `rust-toolchain.toml`, `flake.lock` and `.cargo/config.toml`, falling back to the newest cache with the same
  prefix, and saves with `actions/cache/save` after a passing run only when the exact key missed. After review
  (PR 1e): two caches. The registry (`cargo-registry-<Cargo.lock hash>`) keeps its prefix fallback; the build
  output (`cargo-target-…`) is keyed on the Cargo.lock files, `rust-toolchain.toml`, `flake.lock`, `flake.nix`,
  `nix/**` and `.cargo/config.toml` and restored only on an exact match, since Cargo does not track the C compiler
  or CMake's output and a target folder from another toolchain could survive into this one. Measured on this
  pull request: `check` took 6 min 37 s with an empty cache and about 2 min (1 min 47 s to 2 min 10 s, of which
  about 1 min restores the Nix store and 12 s the Cargo cache) with it. Swatinem's
  rust-cache was not taken: it runs the runner's own `cargo`/`rustc` (rustup would install the toolchain outside
  Nix). `actions-check` allows `actions/cache` (also for the model cache), its `restore` and `save` parts, the
  artifact actions and `attest-build-provenance`, and a `run:` step may set `GH_TOKEN`, only to `${{ github.token
  }}`, for `gh` in release and report recipes.

### 2b. Security tooling (ADR 0005)
- Builds use lock files unchanged: `cargo --locked`, `pnpm install --frozen-lockfile`, `flake.lock`.
  `lock-check` also fails when a lock file is out of date.
- `deps-check`: `cargo deny check` (advisories, licences, bans, sources: crates.io only) and `pnpm audit`. As built
  (PR 1b): one `deny.toml` at the root for every module, with warnings as errors; unmaintained, unsound and yanked
  crates fail too; the licence allow-list is permissive licences plus MPL-2.0 (no GPL, LGPL or AGPL). `pnpm audit`
  covers development dependencies too, since they run on contributors' machines and in CI; it is skipped with a
  message while there is no `pnpm-lock.yaml`.
- `vet-check`: `cargo vet` with imported audits (Mozilla, Google, Bytecode Alliance); critical crates need an
  audit or exemption recorded in `supply-chain/`.
  As built (PR 1b): each module's workspace has its own `supply-chain/` (so a module can move to its own repo),
  importing Mozilla, Google, Bytecode Alliance, Embark Studios and ISRG; `cargo vet --locked` uses the committed
  `imports.lock`. cargo-vet asks for every third-party crate, not only critical ones; non-critical crates get an
  exemption whose `notes` say why, and `vet-check` fails on an exemption without notes or with empty ones.
  `suppress-check` also requires a reason on `deny.toml`'s exception entries (`reason = "…"`, or a `#` comment
  for licence `exceptions`, which have no reason field) and on `#[rustfmt::skip]` (a `//` comment). The licence
  list includes MPL-2.0 (file-level copyleft, fine inside an Apache-2.0 binary when its files are unchanged) and
  Unlicense (whisper-rs).
- `secrets-check`: gitleaks over the tree and, in CI, the pull request's commits; it also runs in the
  pre-commit hook (2c).
  As built (PR 1b): gitleaks' default rules (`.gitleaks.toml`), over every commit in the checkout, the staged
  changes and the unstaged changes to tracked files; findings are redacted. CI must check out the pull request's
  full history (not depth 1) for the commit scan to cover it (task 3.1).
- `actions-check`: zizmor over `.github/workflows/`; every `uses:` pinned to a commit hash; `permissions:
  contents: read` by default.
- Dependabot (`.github/dependabot.yml`) for GitHub Actions (keeps the hash pins current), cargo (both workspaces)
  `flake.lock` (the `nix` ecosystem) and dev container features: weekly, `cooldown: default-days: 7`, minor and
  patch grouped per ecosystem, all flake inputs in one group; npm for the pnpm workspace at the root. The
  `nix` ecosystem is documented for github.com without a preview label: "Dependabot monitors your `flake.lock`
  file and opens pull requests when newer commits are available upstream for your flake inputs"; it has version
  updates but no security updates, and cooldown is supported
  (https://docs.github.com/en/code-security/dependabot/ecosystems-supported-by-dependabot/supported-ecosystems-and-repositories,
  https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference).
  Security updates (which skip the cooldown) need Dependabot alerts and security updates turned on in the repo
  settings; the file alone enables only version updates. CodeQL
  workflow (rust, javascript-typescript, actions; build-mode none); OpenSSF Scorecard workflow (weekly and on
  push to `main`, results published);
  branch protection with required review and checks; GitHub private vulnerability reporting.
- Every change gets a security review; the pull request template has an item for it. How the review is done is
  not prescribed.

### 3. herdr-app in CI
`herdr-app check` and the journeys need the herdr-app binary. The dev shell provides the pinned herdr-app release
(version in `modules/herdr-voice/HERDR_APP_VERSION`) and its sandbox script from the same tag; the check runs
headless. If headless checking turns out to be
impossible, fall back to type-checking `main.js` against the pinned `herdr.d.ts` / `gpui-kit.d.ts` with `tsc
--checkJs` and run `herdr-app check` locally before release. [TO VERIFY in task 3.2] Locally verified 2026-12-16: the
flake's herdr-app 0.1.21 passes `env -u DISPLAY -u WAYLAND_DISPLAY herdr-app check <mod>` on a minimal mod and fails a
broken one (exit 1); still to confirm on the CI runner. As built (PR 1e): `just mod-check` (`scripts/check/mod.ts`, in
`just check` after `module-check`) runs `herdr-app check` on every `modules/<module>/mod/` with `DISPLAY` and
`WAYLAND_DISPLAY` unset and `HOME` and the XDG folders under `.dev/mod-check/`; a mod that throws while it renders
fails, naming the folder. The placeholder mod (`main.js` that renders an empty `div`, `mod.json` with its version)
passes. Without herdr-app it is a note locally and a failure in CI. The `tsc --checkJs` fallback is not needed.

### 3a. Repository settings (applied 2026-12-15)
The `main` ruleset requires a pull request with one approving code owner review, linear history, squash or rebase
merges, no force pushes or deletion, and one status check named `required` from GitHub Actions. Repository admins
may bypass it for pull requests only; while the code owner is the only person, the coordinator merges this way
after an agent review is posted as a comment. Once the agent account exists, the owner changes this as the owner
checklist in decision 5 says (`narrow-code-owners`, ADR 0026): the owner reviews only their code owner paths, and
the rest merges on the checks after the coordinator's independent agent review. Secret scanning with push protection, private vulnerability
reporting and Dependabot alerts are on; workflow tokens are read-only and cannot approve pull requests. Merged
branches are deleted.

### 4. Schema pipeline and compatibility check
- `earful-proto` holds the types (serde + schemars 1) and a method and event table. Its `earful-schema` binary
  writes `modules/earful/schema/earful.openrpc.json` (OpenRPC 1.3.2, definitions at `#/components/schemas`,
  events under `x-events`, protocol version in `info.version`). `clients/ts/scripts/generate.ts` turns the schema
  into `clients/ts/src/generated/` with json-schema-to-typescript (types) and a small generator of its own (method
  and event maps, error numbers). `just schema-gen` runs both; `schema-check` and `client-check` regenerate in
  memory and fail on any difference, naming `just schema-gen`.
- `compat-check` reads the schema at the newest `earful-v*` tag, pre-releases included, since mods pin release
  candidates too (the same file the release attaches), and fails when the version bump is smaller than the change needs. It walks every method, event
  and error from both schemas, following references: a removed method, field, enum value or error, a changed type
  or constraint, a field that is no longer always sent, or a new required request field needs a major bump; an
  addition a minor one; a description a patch. Variants other than enum values are matched by position, so the
  check errs on the side of a bigger bump. Before the first release, or in a clone without tags, it is skipped with
  a message saying so. In a shallow clone it fails, since it cannot tell a missing release from tags that were not
  fetched; CI checks out with full history.
- `script-type-check` runs `tsc --noEmit` over `scripts/`. TypeScript and `@types/node` are development
  dependencies of a root `package.json`, in one pnpm workspace (and one `pnpm-lock.yaml`) with
  `modules/earful/clients/ts`; installs run with `--frozen-lockfile` and without install scripts.

### 5. Release workflows
- `earful-v*` tags: matrix `x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu` (native ARM runner), each
  built twice, without and with `--features vulkan`, and packed into one tarball per architecture (ADR 0017). The
  Vulkan build links `libvulkan.so.1`, so the CPU binary is the entry point and hands over to the Vulkan one only
  when the loader loads and a device starts (`add-voice-dictation` design 5). Built on an older glibc base (Ubuntu 22.04 runners) so the only runtime
  dependency is `libasound.so.2`. One job collects all artifacts, writes `SHA256SUMS`, attaches the schema, and
  creates the release only if every matrix job passed.
- `herdr-voice-v*` tags: `lock-check`, then a zip of the mod folder plus `RECIPE.md` and `preview.png`.
- Nix: `packages.earful` builds from the same source; CI builds it on pull requests that touch `modules/earful/` or
  `flake.nix`. As built (PR 1f): `nix/earful.nix`, nixpkgs' `rustPlatform.buildRustPackage` through
  `makeRustPlatform` with the rust-toolchain.toml toolchain, `cargoLock.lockFile` (crates.io only, so no output
  hashes and no crane input), the source cut down to Earful's workspace and `.cargo/config.toml`. whisper-rs-sys
  gets cmake (with the cmake configure hook off) and `bindgenHook`; `dontCargoUseSystemLibs` keeps nixpkgs from
  forcing a system AWS-LC (`AWS_LC_SYS_USE_SYSTEM=1`), so AWS-LC is built from the crate as in the releases.
  The default is the baseline CPU build without Vulkan (portable, like the tarball's entry point; `GGML_*` set
  in the derivation win over `[env]`); `ggmlV3` and `vulkan` are overrides. Tests are off in the sandbox (they
  need herdr-core and test mode); `checks.earful-version` runs `earful version --json` and checks the version.
  `--remap-path-prefix` maps the toolchain (std's panic locations) to `/rustc` and the build folder to `/build`;
  without it the runtime closure was 1.3 GiB (rustc, cargo, the compiler), with it about 70 MiB, and
  `disallowedReferences` (the toolchain, the compiler wrapper, gcc, binutils) fails a build that brings them back.
  It installs `LICENSE` and `THIRD-PARTY-NOTICES` to `share/doc/earful/` (the notices describe the zig build; this
  one links Nix's libstdc++ instead of libc++), and `meta.license` lists the licences of what is compiled in.

As built (PR 1e, 2026-12-16):
- **glibc 2.35 inside Nix.** The dev shell's compiler links against Nix's glibc (2.42) and writes a `/nix/store`
  interpreter, so release builds link with zig instead: `cargo zigbuild --target <arch>-unknown-linux-gnu.2.35`
  (cargo-zigbuild 0.23.4 and zig 0.17.1 from the shell). zig carries glibc stubs for any version and the C++
  runtime (libc++, static), so the binaries need only glibc and `libasound.so.2` (plus `libvulkan.so.1` for the
  Vulkan build), whatever the runner's glibc. OpenMP is off (`GGML_OPENMP=OFF`): zig has no libgomp and ggml's
  own thread pool needs none. whisper-rs-sys asks for `-lvulkan` without a search path, so the Vulkan build passes
  the shell's loader folder (`pkg-config --variable=libdir vulkan`) in `RUSTFLAGS`; only the name is recorded. So
  every build runs in the flake environment through a recipe and ADR 0019 needs no exception. Verified locally
  (x86_64): the zig-built model tests (`tests/models/`, baseline CPU) pass against the real `tiny` model.
- **Checks on every binary** (`scripts/release.ts`, `elfCheck`): it needs only glibc (`libc.so.6`, `libm.so.6`,
  the loader; since glibc 2.34 the rest of glibc is in libc) and `libasound.so.2`, and `libvulkan.so.1` only in
  the Vulkan build (ADR 0017; not `libgcc_s` or a C++ runtime, which zig links statically); its machine is the
  architecture's; its stack is not executable (`GNU_STACK` without `E`); its interpreter is
  `/lib64/ld-linux-x86-64.so.2` or `/lib/ld-linux-aarch64.so.1`; no RUNPATH; no `GLIBC_` symbol newer than 2.35.
  A build that breaks a rule fails.
- **Variants and layout.** x86_64: `baseline` (ggml for the x86-64 baseline: `GGML_SSE42`, `AVX`, `AVX2`, `FMA`,
  `F16C`, `BMI2` off; `GGML_SSE42` defaults to on when `GGML_NATIVE` is off), `v3` (those on) and `vulkan` (baseline CPU code, so it runs on any CPU with a Vulkan GPU); aarch64:
  `baseline` and `vulkan`. Each variant has its own target folder (`target/earful-release/<arch>-<variant>`),
  since whisper-rs-sys does not rerun CMake when the `GGML_*` variables change. The tarball
  `earful-<version>-linux-<arch>.tar.gz` holds one folder `earful-<version>-linux-<arch>/` with `earful` (the
  baseline, the entry point), `libexec/earful-v3` (x86_64), `libexec/earful-vulkan`, `LICENSE`, `THIRD-PARTY-NOTICES` and Earful's
  `README.md`; the mod's installer unpacks it with `--strip-components=1`. Archives are reproducible for a commit
  (sorted, owner 0, the commit's time, `gzip -n`).
- **Start-up choice** (`crates/earful/src/variant.rs`, `add-voice-dictation` task 8.5): only `earful serve` hands
  over, before any model loads, and only when `libexec/` sits next to the running binary (so development builds
  and the variants themselves never do). It runs `libexec/earful-vulkan` with `EARFUL_PROBE_VULKAN=1` in a child
  with no input or output; the child exits 0 when whisper.cpp's Vulkan backend lists a device. A missing loader
  stops the child before `main` (exit 127), a broken driver crashes only the child, and a probe that takes over 5 s
  is killed. If it passed, `earful` execs `earful-vulkan` with the same arguments; else, on a CPU with AVX, AVX2,
  FMA, F16C and BMI2, `earful-v3`; else it goes on itself. Only `EARFUL_PROBE_VULKAN=1` makes a build a probe (a
  stray `0` or empty export does nothing). `EARFUL_VARIANT=cpu|v3|vulkan` forces a build, for support cases such
  as a GPU that lists fine but fails in inference; a build the release lacks falls back to `cpu`. `serve` logs the
  choice and its reason on stderr (`earful: info: running the v3 build: ...`). The service reports the backend in
  `hello` (`variant::backend`): `vulkan` only in the Vulkan build when whisper.cpp lists a GPU (so a forced
  `EARFUL_VARIANT=vulkan` without one says `cpu`), else `cpu`. A software rasteriser (lavapipe/`llvmpipe`,
  SwiftShader) is no GPU, in the probe or here. ggml already skips Vulkan's CPU-type devices unless
  `GGML_VK_VISIBLE_DEVICES` names one; with lavapipe alone the probe failed, and with `GGML_VK_VISIBLE_DEVICES=0` it passed
  before this filter was added. The protocol's `backend` has no CPU level, so the
  build and its level (`baseline` or `v3`, read from ggml's compile-time CPU features) are only logged when `serve`
  starts (`earful: info: whisper runs on the CPU (v3 build, CPU code for v3)`).
- **Smoke test** on each architecture's own Ubuntu 22.04 runner (glibc 2.35), in `earful-release-pack`: unpack the
  tarball, check its file list, run `version --json` of every variant this machine can start (`earful-v3` needs
  AVX2, `earful-vulkan` a Vulkan loader; a variant that cannot start is named) and compare the version and the
  CPU features. `earful version --json` reports `cpu_features`: what whisper.cpp's system info lists for ggml's
  CPU backend, its compile-time features. So the binary must contain the backend (`null` otherwise), and each
  variant must show its level: on x86_64 the baseline and Vulkan builds none of SSE3, SSSE3, AVX, AVX2, F16C, FMA,
  BMI2; the v3 build all of them; on aarch64 `NEON`; and none `OPENMP`. That proves the `GGML_*` settings reached
  CMake through cargo-zigbuild. Then it runs the Vulkan probe and says what `serve` would pick, and runs `earful
  serve --help` through the choice.
  The entry point has no `libvulkan.so.1` in its NEEDED list (`elfCheck`), so it starts without a loader; the
  probe's failure without one is a unit test.
- **Workflow** `earful-release.yml`: `build` is a matrix of the five (arch, variant) jobs (ubuntu-22.04 and
  ubuntu-22.04-arm), one fixed `just earful-release-build <variant>` step per variant, selected with `if:`
  (a `run:` built from `${{ matrix.* }}` is a template expansion that zizmor flags); `pack` per arch runs
  `just earful-release-pack`; `publish` (tag pushes only) needs `pack`, so it runs only when every build and pack
  passed, attests the tarballs (`actions/attest-build-provenance`, Sigstore) and runs `just release-publish earful
  --publish`, which checks that HEAD is on `origin/main` (`git merge-base --is-ancestor`), so a tag on an
  unmerged commit cannot publish, that it carries `earful-v<Cargo version>`, writes `SHA256SUMS` over the tarballs and
  the schema (`earful.openrpc.json`), creates the release as a draft with every file and then publishes it; a
  failure leaves a draft, which the next attempt replaces. A version with a pre-release part (`0.1.0-rc.1`) is
  marked as a pre-release. `workflow_dispatch`, and pull requests that change the release files
  (the workflow, `scripts/release.ts`, `scripts/lib/release.ts`, `.cargo/config.toml`, `variant.rs`), run the same
  builds and packs and then `dry-run`, the same check without `--publish`, with a read-only token
  (`workflow_dispatch` works only once the workflow is on `main`, so the pull request trigger is how a branch is
  tried). Pull requests that change `flake.lock`, `flake.nix`, `nix/`, `rust-toolchain.toml`,
  `modules/earful/Cargo.lock` or the `justfile` dry-run too, so a Dependabot bump of zig or whisper-rs breaks on
  its pull request, not at tag time. The release workflows restore no cache (zizmor's cache-poisoning
  audit): Nix fetches from cache.nixos.org and builds start clean. `publish` uses the `release` environment (owner
  checklist below).
- **The mod** (`herdr-voice-release.yml`): `pack` runs `just lock-check` and `just herdr-voice-release-pack`
  (`mod-check`, then a zip of `mod/` without the files `herdr-app check` writes, plus `RECIPE.md` and
  `preview.png` from `modules/herdr-voice/`); `publish` attests the zip and runs `just release-publish herdr-voice
  --publish`, which refuses a mod without `earful.lock.json`, `RECIPE.md` or `preview.png`; a dry run lists what is
  missing. The mod's version is `version` in `mod/mod.json`.
- **`earful.lock.json`** (ADR 0016, `scripts/check/earful-lock.ts`): the lock must name a version, a protocol and
  exactly `linux-x86_64` and `linux-aarch64`, each with the release's own asset URL and a SHA-256; `lock-check`
  (in `just check`) checks that offline and never uses the network. `just earful-lock-verify` also downloads the
  release's `SHA256SUMS` (a missing or draft release has none), compares each checksum, checks that each tarball
  downloads (`HEAD`), and that the released schema's `info.version` is the lock's protocol (a schema that is not
  JSON is a protocol problem). Each request times out after 15 s; without a network it is a note locally and a
  failure in CI. It runs in the mod's release and in the CI job `earful-lock`, which runs only when the lock file
  changes and which `required` needs. Before task 8.1 there is no lock file, which is a note.
- **Dry run** (ADR 0004): `just release-dry-run` runs `mod-check`, every variant for this machine's architecture,
  the pack and its smoke test, the mod's zip and both publish checks without `--publish` (only this architecture
  is expected). Publishing needs `--publish` and a tag; nothing else in the repo can create a release.
- **Owner checklist** (repository settings the agents' tokens cannot change). The owner approves only the gallery
  folder, `.github/`, the modules' supply-chain records and their check, the security tools', hooks', JavaScript
  installs' and Cargo builds' settings, and releases (ADR 0026, `narrow-code-owners`). One agent account opens the
  pull requests; GitHub asks for no other approval, and the coordinator's process requires an independent agent
  review before every merge. Items 5 to 8 apply once that account exists.
  1. Environment `release` (Settings → Environments): the owner as required reviewer, "Prevent self-review" off
     (the owner may approve a run they started), "Allow administrators to bypass configured protection rules" off,
     no wait timer; "Deployment branches and tags": "Selected branches and tags", with two tag rules, `earful-v*`
     and `herdr-voice-v*`, and no branch rule. So only a job running for such a tag can use it, only `publish`
     asks for it, and each publish waits for the owner. (Until 2026-12-26 it had no required reviewer, so the
     coordinator released unattended.)
  2. Tag ruleset (Settings → Rules → Rulesets → New tag ruleset), name `release tags`, enforcement Active, targets
     `refs/tags/earful-v*` and `refs/tags/herdr-voice-v*`; rules: restrict creations, restrict updates, restrict
     deletions, block force pushes; bypass list: Repository admin (always). So only an admin (the owner, or the
     coordinator with admin rights) can push a release tag. Owner decision: whether to add the agent account to
     the bypass list so it can push release tags; each publish still waits for the owner in `release` (item 1).
  3. Together with the `origin/main` check in `release-publish`, a release needs an admin-pushed tag on a merged
     commit.
  4. CodeQL on pull requests (harden-release-checks design 1): add its `analyze (rust)`, `analyze
     (javascript-typescript)` and `analyze (actions)` checks to the `main` ruleset's required checks, so a finding
     blocks the merge; until then it is advisory.
  5. The agent account: a GitHub user with two-factor authentication and the Write role on the repository (not
     Maintain or Admin). It is not listed in `.github/CODEOWNERS`, since `vet-check` takes audit approvers from
     there. The coordinator opens pull requests with its token, not the owner's: GitHub does not count an
     author's own review, so the owner could not approve a change to their own paths.
  6. `main` ruleset: "Require a pull request before merging" with 0 required approvals and "Require review from
     Code Owners" on, so a pull request that touches an owned path waits for the owner and every other one merges
     on the checks. Remove the Repository admin bypass, or the coordinator's admin token skips the owner's review
     (owner decision whether to keep a bypass for emergencies).
  7. The independent agent review stays a required step of the coordinator's process, not a GitHub rule: an agent
     that did not write the change reviews it, and the coordinator merges only when it has no open findings.
  8. Check: a pull request from the agent account that changes only module code merges on green checks; one that
     changes `.github/`, `gallery/`, a module's `supply-chain/` folder, `scripts/check/vet.ts`, `deny.toml`,
     `.gitleaks.toml`, `.gitleaksignore`, `lefthook.yml`, `pnpm-workspace.yaml`, `.npmrc` or `.cargo/config.toml`
     waits for the owner.
- **Third-party notices** (task 4.5, PR 1f): `modules/earful/THIRD-PARTY-NOTICES`, committed and packed into
  every tarball; `earful-release-pack` refuses notices that `notices-check` finds stale. `scripts/notices.ts`
  writes it (`just notices-gen`) from pinned sources only, so a commit gives one file: cargo-about 0.9 (nixpkgs;
  cargo-deny lists licences but not their texts), JSON output, over the release crates (default and `vulkan`
  features, the two Linux targets, no build or dev dependencies, offline, `--fail`; `accepted` must equal
  `deny.toml`'s allow list), rendered with crate names but no versions, so a version bump alone changes nothing.
  Written out by hand: AWS-LC (aws-lc-sys's combined `LICENSE` verbatim, fiat-crypto's licence and the
  jitterentropy notice from `jitterentropy.h`, aws-lc-rs's `LICENSE`; cargo-about had matched the combined file to
  bare SPDX templates, `Copyright (c) <year> <owner>` and the ISC licence naming its own author), whisper.cpp and
  ggml (MIT; whisper-rs-sys's Unlicense covers only the binding) from the vendored `whisper.cpp/LICENSE`, the YaRN
  notice in `ggml-cpu/ops.cpp` (the generator fails if the line goes, so an upgrade is looked at), the Vulkan
  headers' notice (Apache-2.0 OR MIT, compiled into the Vulkan build through `vulkan.hpp`), the `LICENSE.TXT` of
  libc++, libc++abi and libunwind from zig's lib folder, zig's compiler-rt (MIT) and the Rust standard library:
  the in-tree notices of the toolchain's `COPYRIGHT-library.html` (its other crate list also names build tools and
  misses some of std's crates), and the `LICENSE-MIT` of each crates.io crate std links on Linux at the version
  of rust-src's `library/Cargo.lock`, fetched through a throwaway workspace under `target/`. `notices-check` also
  fails on any unfilled template placeholder in the text. Findings: the LLVM exception waives the Apache-2.0
  notice for compiled libc++, but its pre-2019 code is also NCSA/MIT (the "legacy" part of its licence), which
  asks for one, so the libc++ texts are included after all. zig's glibc stubs only resolve symbols at link time;
  glibc itself is the system's, linked dynamically. The startup files zig compiles in (crt1, crti, crtn and
  libc_nonshared) carry the FSF's linking exception, except `csu/init.c`, a single constant; so no glibc notice.
  ggml's llamafile code (`GGML_LLAMAFILE`, off in whisper.cpp builds) and KleidiAI (off) are not built. The
  models are downloaded, not shipped (Earful's README says so); the mod zip bundles nothing third-party.
- Thread pool (task 4.6, measured 2026-12-17): OpenMP was about 15% faster than ggml's own thread pool, and
  release builds still leave it off.
  - How: the model tests' word error rate test (`tiny` and `base` on `en-raven.wav` and `de-erlkoenig.wav`, the
    first including the model load), in two development builds (gcc 16, x86-64-v3) that differed only in
    `whisper-rs/openmp` (`GGML_OPENMP=ON`, libgomp). 4 threads pinned to 4 of the 8 logical CPUs of an Intel Xeon
    E3-1505M v6 (4 cores, 2 threads each, 3.0 GHz); 6 runs of each build, alternating, on a shared machine with a
    load average of 7 to 9.
  - Result: the four transcriptions took 10.2 s in all with ggml's pool (median; 9.3 to 11.0 s) and 8.7 s with
    OpenMP (8.3 to 8.8 s). Per transcription, OpenMP's median was lower in every case: `tiny` 1.5 against 2.0 s in
    English and 1.5 against 1.6 s in German, `base` 2.9 against 3.4 s and 2.8 against 3.1 s.
  - Not measured: an idle machine, other thread counts, aarch64, the zig-built release binaries.
  - Why it stays off: the release build cannot link OpenMP. zig has no libgomp, and ADR 0017 lets a release binary
    need no shared libgomp. Worth trying again only with a statically linked OpenMP runtime.
- Not yet: `cargo binstall` metadata (architecture §7), and a verified first release (tasks 4.1 to 4.4 are
  verified with dry runs only, since no tag may be pushed yet).

### 6. Placeholders
`earful version --json` prints `{"version": env!("CARGO_PKG_VERSION"), "protocol": "1.0.0"}`; `earful-proto` has the
protocol 1.0.0 types (`add-voice-dictation` tasks 1.1–1.2 landed with the schema pipeline); the mod's `main.js` renders nothing. This proves every pipeline end to end before features land.

## Risks / Trade-offs

- [ARM runners cost or availability] → Cross-compile with `cross` as a fallback.
- [whisper.cpp build time in CI] → Cache with `Swatinem/rust-cache` and sccache.
- [herdr-app check may need a display] → Fallback in decision 3.
- [The herdr-app sandbox script is a development tool, not a published interface] → Pin it with the release, keep
  all use behind the `herdr` fixture, and ask upstream to support it.
- [Screenshots differ between machines] → Fixed fonts and size from the dev shell, software rendering, tolerance in
  `journey-check`.
