# Design

## Context

Proven on agentbox (NixOS, no root): PulseAudio from nixpkgs with a null sink `vmic_sink` and a remapped source
`vmic` as the default source; ALSA routed to it by `pcm.!default { type pulse }` in a test HOME's `.asoundrc`, with
`ALSA_PLUGIN_DIR` at nixpkgs `alsa-plugins` and `LD_LIBRARY_PATH` at nixpkgs `alsa-lib` (which also lets the
release tarball find `libasound.so.2` on NixOS). Earful rc.1 then ran `earful start --sink return`,
`paplay -d vmic_sink <clip>.wav`, `earful finish`, and transcribed a LibriVox clip from
`modules/earful/tests/models/fixtures/`. The run used the user's default PulseAudio socket; the tooling must not.

The journey runner already starts an isolated headless herdr-app (`scripts/journeys/lib/herdr.ts`, Weston with
Xwayland) and drives it with `do`, `click`, `type`, `key` and `shot`.

## Goals / Non-Goals

**Goals:** an agent can test herdr-voice end to end, as a person would, on its own; every release candidate gets
the same real-audio checks and an agent run of a written plan; manual plans shrink as journeys take over.

**Non-Goals:** tooling for people to test by hand (it works for them too, but is not shaped for them); a real
hardware microphone; macOS; a UX checklist; storing run reports in the repo.

## Decisions

### 1. The virtual mic: a private PulseAudio per sandbox
`scripts/vmic/vmic.ts`, behind `just vmic start|stop|play <wav>|say <text>|env`. `start <dir>` runs
`pulseaudio -n --daemonize=no --exit-idle-time=-1 -F <dir>/pa.pa` with `XDG_RUNTIME_DIR`, `HOME` and
`PULSE_RUNTIME_PATH` inside `<dir>`, so it never shares the user's sound server and two sandboxes never share one.
`pa.pa` is the proven one (native protocol, `vmic_sink`, `vmic` as default source and sink). `env` prints the
variables a program needs to record from it: `PULSE_SERVER`, `HOME` with the `.asoundrc`, `ALSA_PLUGIN_DIR`,
`LD_LIBRARY_PATH` (from the dev shell, not hard-coded store paths). `play` runs `paplay -d vmic_sink` and returns
when the clip has played, so a caller can `finish` right after. `stop` kills it by its pid file; the reaper of
`scripts/dev.ts` also stops one left behind. The dev shell gains `pulseaudio` and `alsa-plugins`.

Clips: the fixtures under `modules/earful/tests/models/fixtures/` (public domain, `SOURCES.md`), referred to by
name. Synthetic speech fits the privacy rule; a person's recording never goes in.

### 2. Speaking any text: piper, after an assessment
`vmic say <text>` renders text to a WAV with a local text-to-speech engine and plays it, so an exploring agent can
say "add a test for the login flow" instead of picking among a few clips. Candidate: piper (nixpkgs
`piper-tts`) with one English voice, fetched and checksummed like the test models (`scripts/model-cache.ts`).
espeak-ng is the fallback: smaller and robotic, but the rc.1 trial (design 7) used it and Whisper understood it. Either is a new
dependency of the dev shell and the voice a new download, so task 1.3 starts with the assessment ADR 0020 asks for
(Proposed in #31) and records the voice's licence next to it. Until then `say` is absent and clips are used.

### 3. Real-audio journeys are a separate kind
ADR 0018 requires journeys to run against Earful's test mode and to check in storyboards. Real audio and real models
give text and timing that vary, so real-audio journeys:
- are Playwright journeys with `test.use({ journeyOptions: { earful: "real" } })`, in files named
  `*.real.journey.ts`, which `journey-run` and `journey-check` skip and `just journey-real` alone runs;
- write no storyboard and nothing that is checked in; screenshots and a GIF of each path go to
  `.dev/journeys/real/` for the report;
- assert what the person sees as the other journeys do, and assert the text by words, not bytes: the transcript
  must contain the clip's key words (the same tolerance as `just model-test`).
With `earful: "real"` the fixture starts a virtual mic for the sandbox, gives the window its environment, and puts a
release build of Earful (from this commit, or the lock file's release with `--release`) where the mod installs it
from: a local copy of the release served as the test-mode fixture already serves one (`serveRelease`).

Models: the first journey downloads one small model through the mod's setup, from Earful's real catalogue. To keep
runs fast, `journey-real` keeps a cache in `.dev/cache/earful-real-models/` and the fixture copies a cached,
checksum-checked model into the sandbox's data folder for every path that starts after setup. The setup path
downloads for real, so the catalogue's URLs are exercised on every release candidate.

CI runs `journey-real` on every `*-rc.*` tag and by hand (a workflow like `model-test.yml`, caching the models).

### 4. `just explore`: one sandbox, kept until stopped
`just explore [--release <tag>]` starts: a virtual mic, a headless herdr-app through `lib/herdr.ts` with its own
name (prefix of `scripts/dev.ts`, so `just dev-clean` reaps it), XDG folders and core, and Earful (the working tree's
release build, or the tag's real tarball). With `--release` it installs the mod from the release zip the way the
README tells a person to, so the sandbox starts as a fresh user's machine. Folders go in `.dev/explore/<name>/`.

It then prints, and exits leaving the sandbox up:
- the sandbox's name, and the commands to drive it (`just explore-do <name> click|type|key|do|status …`, a thin
  wrapper over the sandbox script);
- how to drive it from a scratch Playwright script (`Herdr.attach(name)`, a new method beside `Herdr.start`);
- `just explore-shot <name> <file>` for a screenshot, `just explore-record <name> start|stop <file.gif>` for a GIF
  (screenshots at a fixed rate, put together with the storyboard GIFs' ffmpeg settings);
- `just vmic play|say` with the sandbox's mic.
`just explore-stop <name>` (or `--all`) takes it all down and removes its folder. Nothing it starts uses a fixed
port, display or socket, so it runs beside `journey-check` and other explore sandboxes.

### 5. Plans: Markdown with ids, checked
Plans live next to what they test: the mod's in `modules/herdr-voice/tests/plans/<plan>.md`; a module that has
plans has that folder. The format (in `scripts/plans/README.md`, the only place it is described):

```markdown
# Setup

## SETUP-1 First run installs Earful
Steps:
1. ...
Expected:
- ...

## SETUP-2 Model download shows progress
Journey: setup.real.journey.ts › downloads a model
```

`plans-check` (in `just check`) fails when: a case id is not `<PREFIX>-<n>` or is used twice in a module; a case
has neither steps and expected results nor a journey; a case has a journey and still has steps (an automated case
shrinks to its link); the journey file or the test title it names does not exist. Ids are never reused, so reports
and issues can cite them. A pull request that changes behaviour updates the plan cases for it, as it updates
journeys; review checks that (it is not mechanical).

The release-candidate plan, `release-candidate.md`, starts from nothing: a clean `just explore --release <tag>`,
the mod installed from the release zip, Earful installed by the mod's setup, a model downloaded, a real dictation
into an agent's pane, then the settings, removing and re-adding the mic, and uninstalling.

### 6. Charters and reports
A charter is a plan file with `kind: charter` in a front-matter line and three sections: Mission, Timebox, Report
(what to look for and what to hand back). `plans-check` checks those sections. The first one is
`modules/herdr-voice/tests/plans/ux.charter.md`: a fresh user's first session, judged on the agent's own taste
for clarity, feedback and recovery. The tester is unbiased: it reads only the public README and uses the app, with
the virtual mic, and reports findings ranked by severity, with screenshots. There is no list of things to look for.

`just plan-run <plan> [--release <tag>]` prints a report skeleton: the plan, the commit or tag, the Earful and
herdr-app versions, and per manual case a line `<id>: pass | fail | blocked — notes`; for a charter, its mission and
sections for findings. With `--release` it finds or opens the issue `<tag>` labelled `release-candidate`
(as `scripts/ci-issue.ts` does for `model-test`) and prints the `gh issue comment` command to post the filled report.
Each finding becomes its own issue (or a comment on the pull request being tested) with the case id, steps and a
screenshot; the report links them.

### 7. Why agents' taste is trusted: the rc.1 trial
Before this change, an agent ran a blind UX session on rc.1 by hand. It read only the public README and used the app,
installed from the release zip into a fresh herdr-app home, with a virtual mic fed with espeak-ng clips. It reported
findings ranked by severity, with screenshots. It found 9 of the 13 problems the owner had found by hand, plus bugs
he had not (for example, the limit accepting "abc", and a recording from the null device that could not be
cancelled). So the owner decided: no UX checklist and no UX ADR. Agents judge on their own taste, guided by a
charter. `ux.charter.md` is that brief, and it runs on every release candidate, starting with rc.2.

The trial also showed what the tooling must handle. On a loaded machine, half of the recordings ended at once with
`mic_lost`. The virtual mic must be shown to be reliable before an agent trusts what it finds (task 1.1), and
espeak-ng speech was good enough for Whisper.

## Risks / Trade-offs

- [A virtual mic is not a real one: no noise, no device changes, no permission prompts] → Clips include noise
  fixtures; device changes stay with the test-mode journeys; real hardware stays task 3.1b of
  `add-repo-foundation`.
- [Real-audio journeys are slow and can flake on timing] → Not in `just check`; generous timeouts; a flake is a bug,
  as for every test.
- [The real setup path depends on the network and the model host] → Only that path downloads; a failure names the
  URL so it is told apart from a product bug.
- [Plans drift from the product] → Same pull request rule, the link check, and the release-candidate run that uses
  them.
- [Agents' taste differs from the owner's] → The rc.1 trial caught 9 of the owner's 13 findings; the owner still
  reviews every release candidate's report.

## Open Questions

- Does a real-audio journey kind need ADR 0018 amended, or is design 3 enough?
- piper or espeak-ng, and does ADR 0020 (crates) also cover dev-shell tools and voice files?
- Is downloading for real on the setup path acceptable, or should every model come from the cache?
- `journey-real` in CI on release-candidate tags, or only the agent run?
- Should a missing release-candidate report block the release by a check, or is review enough?
