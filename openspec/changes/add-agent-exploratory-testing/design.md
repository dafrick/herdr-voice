# Design

## Context

Proven on agentbox (NixOS, no root): PulseAudio from nixpkgs with a null sink and a remapped source as the default
source; ALSA routed to it by `pcm.!default { type pulse }`, with nixpkgs `alsa-plugins` and `alsa-lib` (the latter
also lets the release tarball find `libasound.so.2` on NixOS). Earful rc.1 then ran `earful start --sink return`,
the clip was played into the sink, `earful finish`, and a LibriVox clip from `modules/earful/tests/models/fixtures/`
came back as text. That run used the user's own PulseAudio socket; the tooling must not.

The journey runner already starts an isolated headless herdr-app (`scripts/journeys/lib/herdr.ts`), and
`scripts/dev.ts` gives recipes short private runtime folders and reaps what they leave.

## Goals / Non-Goals

**Goals:** an agent can test herdr-voice end to end, as a person would, on its own; every release candidate gets
the same real-audio checks and an agent run of a written plan and the UX charter; manual plans shrink as journeys
take over.

**Non-Goals:** tooling shaped for people testing by hand; a real hardware microphone; macOS; a UX checklist; run
reports in the repo; a check that blocks a release.

## Decisions

### 1. The virtual mic: a private sound server per sandbox
`scripts/vmic/` starts a PulseAudio of its own for each sandbox, with a null sink and a remapped source as the
default source and sink. It plays a clip into it on cue, returning once the clip has played, and stops it again. What
must hold:

- **Isolation.** The server's socket is in the sandbox's runtime folder: a short folder under `/tmp` named by a hash,
  as `scripts/dev.ts` makes them, so it stays well under the 108-byte socket path limit in a deep worktree. It
  never uses the user's sound server, and two sandboxes never share one.
- **Security.** Only the Unix socket, in a 0700 folder; no TCP or network modules. Anonymous auth is acceptable only
  because of that folder.
- **The environment contract.** The mic gives a program the variables it needs to record from it: `PULSE_SERVER`,
  and an ALSA config chosen by `ALSA_CONFIG_PATH` (alsa-lib's own config, then the default set to pulse), never by
  HOME, because the herdr-app sandbox gives the window a HOME of its own. The libraries depend on the system:
  - Where the system has no `libasound.so.2` (NixOS), the dev shell's `alsa-lib` (`LD_LIBRARY_PATH`) and
    `alsa-plugins` (`ALSA_PLUGIN_DIR`) are used.
  - Elsewhere, such as the Ubuntu runner, the system's `libasound` and its pulse plugin are used. Loading nix
    libraries into a binary built against the system's glibc can fail.
  - If no pulse plugin is found, the mic refuses to start and says what is missing. If the runner image lacks
    `libasound2-plugins`, the CI jobs that need the mic get one explicit `apt-get install` step. That is a
    documented exception to "one recipe per job" (ADR 0019), with a comment in the workflow. Task 1.5's smoke test
    decides whether it is needed.
- **Cleanup.** Every process it starts (the server, the player, espeak-ng) carries `HV_VMIC=<folder>` in its
  environment. The reaper in `scripts/dev.ts` matches it, as it matches `HERDR_APP_HOME` and `HC_SESSION` today. A
  sandbox killed outright is cleaned up by the next start or by `just dev-clean`. Stopping removes the folder and the
  WAVs that `say` wrote.
- **Linux only.** PulseAudio, `alsa-plugins` and espeak-ng join the Linux dev shell only, like ALSA (ADR 0017).
  On macOS the recipes that need them stop and say to use the dev container.

Clips are the public-domain fixtures in `modules/earful/tests/models/fixtures/` (`SOURCES.md`).

### 2. Speaking any text: espeak-ng
`say <text>` renders the text to a WAV with espeak-ng and plays it into the mic, so an exploring agent can say what it
needs. espeak-ng is a nixpkgs package in the dev shell like the others, ships its own voices, and is never shipped
with the product (GPL-3.0-or-later and PulseAudio's LGPL concern only these separate processes). It sounds robotic,
but in the rc.1 trial (decision 7) Whisper understood it. Synthetic speech fits the privacy rule.

### 3. Real-audio journeys are a separate kind
ADR 0021 covers the user journeys: they run against Earful's test mode, and CI builds their storyboards. Real-audio
runs are a separate kind of test, outside that record, so ADR 0021 stays as it is. Real audio and real models give varying
text and timing, so real-audio journeys:
- are journey files named `*.real.journey.ts` with the option `earful: "real"`; `journey-run` and `journey-check`
  never run them, and `just audio-journey-run` runs only them;
- write no storyboard and nothing checked in; their screenshots go to `.dev/journeys/real/` for the report;
- assert what the person sees as other journeys do, and assert transcripts by their key words.

With `earful: "real"` the fixture gives each sandbox a virtual mic and serves the mod an Earful release to install:
the working tree's release build locally, or with `--release <tag>` the tag's published assets.

**Models.** The runs share `just model-test`'s cache (`scripts/model-cache.ts`, the same folder and the same CI
cache key) and pick a catalogue model that is in `modules/earful/tests/models/models.json`, at the same checksum.
`dev-clean` keeps that cache (`.dev/cache/`), so cleaning up costs no download. The fixture copies the cached model
into each sandbox, so setup finds it installed. With `--download` the setup path alone starts without it, and the
mod downloads it from Earful's real catalogue. On a cache miss the cache is filled once from the pinned URLs, and the
run says so.

**CI.** One run per herdr-voice release candidate: a workflow triggered by `workflow_run` when "herdr-voice release"
completes successfully for a `herdr-voice-v*-rc.*` tag, so the release's assets exist. A release made with the
workflow token raises no `release` event for other workflows. It runs `audio-journey-run --release <tag> --download`:
the real download is tested in CI, on what ships, and nothing is built. Earful tags do not trigger it; the mod's
release candidate pins the Earful it tests. The model cache is restored, never written, there: tag runs cannot read
a cache saved on another tag, so it is written by `model-test.yml` on `main`. The budget is about 15 minutes; past
about 20, the journeys are trimmed.

A release candidate has passed when that CI run is green and an agent's report of the release-candidate plan and the
UX charter is posted in its issue. The owner checks that in review; no check enforces it.

### 4. The explore sandbox
`just explore-run start [--release <tag>]` starts a virtual mic, a headless herdr-app through `lib/herdr.ts` (sandbox name
prefix and folders as `scripts/dev.ts` gives them, so the reaper and `dev-clean` find it), and Earful in the window's
environment. With `--release` the mod is installed from the release zip the way the README tells a person, and the
mod's setup installs that release's Earful. It prints the sandbox's name and how to drive it, and leaves it running.

`explore-run` forwards its arguments to `scripts/explore.ts`, so every command is reachable through `just`
(ADR 0004), and `just explore-run --help` lists them: start, then click, type, key and `do` as the sandbox script has
them, a screenshot, a GIF recording, and `play`/`say` into the mic, each given the sandbox's name. They are commands
within one session, so one recipe forwards them all rather than one recipe each. A scratch Playwright script can
drive the same sandbox through `Herdr.attach(name)`. `just explore-clean [<name>]` takes one or all down. Nothing uses
a fixed port, display or socket.

### 5. Plans
Plans live next to what they test: the mod's are in `modules/herdr-voice/tests/plans/`. The file format is described
only in `scripts/plans/README.md`. What it must guarantee:
- a plan's title names its case-id prefix (`# Setup (SETUP)`), and its cases are `SETUP-1`, `SETUP-2`, …; prefixes
  are unique in a module, and an id is never reused, so reports and issues can cite it;
- a case has either steps and expected results, or only a link to the journey test that automates it, so automated
  cases shrink to a line;
- `plans-check` reports each problem as `file:line: rule: message`, like every check.

A pull request that changes behaviour updates its plan cases, as it does its journeys; review checks that.

The release-candidate plan, `release-candidate.md`, starts from a clean `just explore-run start --release <tag>`: the mod
from the release zip, Earful installed by setup, a model downloaded, a real dictation into an agent's pane, then
the settings, removing and re-adding the mic, and uninstalling.

### 6. Charters and reports
A charter is a `*.charter.md` file in the same folder, with three sections: Mission, Timebox and Report. `plans-check`
checks them by the file name. The first is `ux.charter.md`, briefed like the rc.1 trial: the tester knows only the
public README and the app, uses the virtual mic, judges by its own taste, and reports findings ranked by severity,
with screenshots. It has no list of things to look for.

`just plan-report <plan> [--release <tag>]` prints a report skeleton naming the versions under test and each manual
case. With `--release` it finds or opens that tag's issue labelled `release-candidate` (as `scripts/ci-issue.ts`
does for `model-test`) and prints the command that posts the report there. Each finding is its own issue, or a
comment on the pull request under test, citing the case id when there is one; the report links them.

### 7. Why agents' taste is trusted: the rc.1 trial
Before this change, an agent ran a blind UX session on rc.1 by hand. It read only the public README and used the app,
installed from the release zip into a fresh herdr-app home, with a virtual mic fed by espeak-ng clips. It found 9 of
the 13 problems the owner had found by hand, plus bugs he had not, such as the limit accepting "abc" and a recording
from the null device that could not be cancelled. So the owner decided: no UX checklist and no UX ADR. Agents judge
on their own taste, guided by a charter, on every release candidate.

The trial also showed a weakness: on a loaded machine, half of the recordings ended at once with `mic_lost`. The mic's
tests must show it is reliable before an agent trusts what it finds.

## Risks / Trade-offs

- [A virtual mic is not a real one: no noise, no device changes, no permission prompts] → The clips include noise
  fixtures; device changes stay with the test-mode journeys; real hardware stays task 3.1b of `add-repo-foundation`.
- [Real-audio runs are slow and can flake on timing or load] → Not in `just check`; generous timeouts; a flake is a
  bug, as for every test.
- [The download run depends on the network and the model host] → Only that path downloads, and a failure names the
  URL, so it can be told apart from a product bug.
- [Plans drift from the product] → The same-pull-request rule, the link check, and release-candidate runs that use
  them.
- [Agents' taste differs from the owner's] → The owner reviews every release candidate's report.
