# Tasks

One pull request per task. Each starts with a failing test. For a race, it starts with a reproduction under load
(`stress-ng --cpu 16`, as #62 did) that fails before and passes after. Each clean-up pull request lowers
`timing-allow.json` by what it fixes.

## 0. Owner

- [x] 0.1 Decide the sources and the history. Decided: GitHub's `ubuntu-24.04` (information only), the owner's
  machine as the gate, and run artifacts kept for 90 days (design 6, 7)
- [ ] 0.2 After 3.4 and dafrick/agentos#39: turn on the agentos module, create its fine-grained token (Actions:
  write, this repo only, one year) and its signing key, and add the machine to `machines.json` and
  `allowed_signers`

## 1. The guard, first

- [x] 1.1 `scripts/check/timing.ts` in ratchet mode, and `timing-check` in `check_steps` (design 4), with the
  current findings' fingerprints in `timing-allow.json` (design 4). Failing fixtures first:
  - each rule fires: `Duration`, `SECOND`, `recv_timeout`, a bare `sleep(`, a shell `sleep 0.5`, `timeout:`;
  - a new finding fails, also when the same change removes another; a listed finding no longer found fails; a
    moved line passes; an edited line fails;
  - a ceiling passes, and a fake file passes;
  - a marker without a reason fails (`suppress-check` gains it).

## 2. The measurement

- [x] 2.1 `modules/earful/tests/perf/` behind `EARFUL_PERF=1`, and `just perf-run`, with `state_publish_ms`,
  `start_to_recording_ms` and `cpu_calibration_ms`. Test first: each prints one line that matches the night
  schema
- [x] 2.2 The other test-mode metrics: Stop to transcribing, level stop and rates, the cancels, service start and
  exit
- [x] 2.3 The real-model metrics: model load, real-time factor and Stop to text for tiny and base, and peak
  memory. Test first: a missing model fails the run with its name. The Vulkan metrics follow in their own pull
  request once `switch-to-transcribe-cpp` gives Earful a Vulkan device
- [x] 2.4 `binary_bytes` from the release build in `scripts/release.ts`. Test first: the recipe fails on a missing
  or unstripped binary

## 3. Comparing, storing, reporting

- [x] 3.1 `scripts/perf.ts`: the pure comparison of design 8. Tests first, with fixture histories:
  - fewer than 5 nights;
  - another CPU model;
  - one suspect night;
  - two consecutive valid nights;
  - an invalid night in between, which neither confirms nor resets;
  - a re-run that clears;
  - under the floor;
  - a broken budget;
  - a frozen reference read from an issue body;
  - recovery;
  - a reference reset after a person closes the issue.
- [x] 3.2 `perf.yml` (design 12), GitHub as information only: artifacts kept 90 days, the window read with
  `actions: read`, the summary, `perf-job` on failure. `actions-check` and zizmor clean; not in `required`. Test
  with a fake `gh` that listing and downloading the window picks only nights from the same source and CPU model.
  Dispatch it once on `main` and link the summary in the pull request. Dispatched on `main` (46a7e6e): a valid
  GitHub night and its summary, https://github.com/dafrick/herdr-voice/actions/runs/50725794020
- [x] 3.3 The issues: `perf-regression` per metric (open, edit the body, one comment and close), the GitHub
  numbers next to the owner's, and the missing-run issue (`perf-missing`, assigned to `dafrick`, one comment
  per further missed night, closed by the next valid night), and `perf-noisy` per metric noisy on three valid nights in a row. `perf-watch.yml` and `just perf-watch-verify` find a
  night with no run at all. `scripts/ci-issue.ts` gains a
  body and editing. Tests with a fake `gh`: no duplicate issue, no comment on an ongoing regression, one on recovery; for the missing-run issue: no run,
  a busy night, a refused payload, a second missed night that comments, and a valid night that closes it
- [x] 3.4 The owner's machine:
  - `perf-ingest.yml`, dispatch-only, with `permissions: {}` and per-job permissions (design 10a). Tests first
    that each of these is refused, naming only its enum reason:
    - another actor, another ref, a bad or missing signature, a key not in `allowed_signers`;
    - the schema: an extra key, an unknown metric, NaN, an out-of-bounds number, an oversize or unsafe string;
    - a commit off `main`, or one that did not pass `required`.
  - Tests that the report renders no free text, that a tampered reference block is refused, and that artifacts
    of branch runs are ignored. zizmor finds no `${{ inputs.* }}` in `run:`.
  - `scripts/perf/nightly.sh`, which takes the token, key, machine id and clone from the environment or
    `$CREDENTIALS_DIRECTORY` (design 11); the units only as a reference. Tests first: each missing input fails
    with its name. Then: choosing the commit, the busy checks of design 11 (tests
    with fake `/proc` files), the same-night re-run, and the dispatch.
  - `scripts/perf/README.md`: agentos sets up the owner's machine (agentos#39); a new machine's
    `allowed_signers` pull request; the manual steps only as a fallback for other machines; `scripts/perf/allowed_signers` and
    `night.schema.json`.
- [ ] 3.5 The release gate, once 3.3 and 3.4 have run on real nights: `release-publish earful` and its dry run
  refuse while a `perf-regression` or `perf-noisy` issue is open, warn prominently after one or two missed nights, and refuse after three, with the count derived from the
  artifacts (design 9). Tests with a fake `gh`: refused
  with the message of design 9, passing once the issue is closed, a warning after one and two missed nights, a refusal naming the nights after three, cleared by a valid night,
  nothing before the machine's first valid night, and the
  mod's release not gated

## 4. Speed assertions leave the push checks (inventory (a))

Each task starts only once its metrics have been recorded on two nights of each source.

- [ ] 4.1 The state and start assertions: `svc:1196`, `svc:715`, `svc:1549`, `svc:1566` (upper half), `ses:168`
- [ ] 4.2 The rates: `ses:183`, `ses:1209`, `E/src/audio/capture.rs:647`, `E/src/audio/monitor.rs:282`
- [ ] 4.3 Cancel and exit: `ses:307`, `ses:946`, `ses:966`, `cancel_at_once`, `cfg:646`, `cfg:1624`, `cfg:1659`
- [ ] 4.4 The model tests: `mt/engine.rs:272`, `:314`

## 5. Helpers and ceilings (inventory B1, (c))

- [x] 5.1 `HANG` and `MODEL_HANG` (design, "(c)"), and fakes that block forever, in their own process group and
  killed on drop. Test first: an aborted test leaves no child process behind
- [x] 5.2 `tests/common`: `serve`, `connect_hello`, `call`, `wait_for`, `wait_exit`, `recv` and `closes` lose their
  limit, and so do their direct call sites, in `svc` and wherever the change breaks the build (`ses`, `cfg`,
  `device_tests.rs`, `mt/` and the perf tests). The B3 windows keep a marked explicit timeout until 6.2
- [x] 5.3 The own helpers of `ses`, `cfg` and `device_tests.rs` (`until_state`, `until_event`, `idle`, `ended`,
  `device_levels`, `devices_event`, `until_closed`) lose their limit, and their call sites change
- [x] 5.4 `E/src/session/tests.rs` (`wait_until` without a limit), `finish_within` in `E/src/audio/capture.rs`, and
  the unit ceilings of (c) in `src/`
- [x] 5.5 `herdr_sink.rs` and `x11_clipboard.rs`, including `text()` waiting up to the ceiling
- [x] 5.6 The journeys: `waitMs` raised to 60 s, and the small ceilings in `lib/` and `j/helpers.ts`; clerical:
  the fixtures' `timeout = 1` and `cli-check`'s 10 s

## 6. Races (inventory B2 to B7)

- [ ] 6.1 Product timers in tests set to the ceiling through `Options` and `Fetch` (B2), including `svc:317`
- [ ] 6.2 Barriers for the "nothing arrives" windows (B3), with the hub's ordering test first and the reason
  written next to each barrier; the `monitor.rs` test that nothing comes after `ended`
- [ ] 6.3 The fixed sleeps of B4 in `svc`, `ses`, `src/session/tests.rs`, `monitor.rs` and `device_tests.rs`
- [ ] 6.4 The fixed sleeps of B4 in `herdr_sink.rs`, `x11_clipboard.rs` and `clipboard.rs:957`
- [ ] 6.5 The capture `Clock` for the worker and `FileSource` (B5). Test first: stepping the clock past the stall
  window without delivering audio gives `Lost`
- [ ] 6.6 The download gates (B5): a "request seen" signal and a held body in `fixture_http`
- [ ] 6.7 `svc:855` marked before `env.serve()` and `ses:761` without its upper bound (B7; clerical's timeout
  fixture is in its own repo now)
- [ ] 6.8 TypeScript: `scripts/dev.test.ts` and `sandbox.test.ts` (a FIFO before `exec`)
- [ ] 6.9 Journeys, part 1: the `until` gates in `dictate.journey.ts`, `audio.until` for J1.4's 12 s tone, and the
  limit gate for J1.5
- [ ] 6.10 Journeys, part 2: the popup focus marker and the keeper's pass count, and state waits in
  `setup.journey.ts`. Run each touched journey ten times at a load above 10

## 7. Done

- [ ] 7.1 `timing-allow.json` is empty: delete it and the ratchet mode; the `timing:` markers on the allowed lower
  bounds; one line in CONTRIBUTING's "Commands" that points to the rule
- [ ] 7.2 Tick this task and run `openspec archive nightly-performance --yes`, in a pull request of its own
