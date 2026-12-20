# Design

## Context

`just check` runs on every push (pre-push hook) and in CI. Its tests and journeys pass or fail on time in three
ways: they assert that something is fast, they race a timer, or they stop a hung test. Only the last kind belongs
there. Flakes so far, all under load: #50 (20 failures in 200 stressed runs before #62), the capture stop tests
of #62 (100 of 100 at load 25 to 35), #41, #14, #34, #52, J1.2 (#73), J1.4 (#80), and #72, still open (sample
"Greet" and J1.3 time out at load 6 to 10).

The inventory below is from main at 18bfcd6. Paths: `svc` = `modules/earful/crates/earful/tests/service.rs`,
`ses` = `…/tests/sessions.rs`, `cfg` = `…/tests/config_models.rs`, `src/` = `…/crates/earful/src/`, `mt` =
`modules/earful/tests/models/`, `j/` = `modules/herdr-voice/tests/journeys/`, `lib/` = `scripts/journeys/lib/`.

### (a) Speed assertions: 17, all leave `just check`

| Where | Asserts | Flaked |
|---|---|---|
| `svc:1196` | a state change goes out at most 100 ms after it is due (3 callers) | #50, #62 |
| `svc:715` | `service connect` starts the service in under 3 s | |
| `svc:1549` | connect while the old service stops, under 3 s | |
| `svc:1566` | pre-hello close under 2 s (the 500 ms lower half stays) | |
| `ses:168` | `recording` within 750 ms | |
| `ses:183`, `ses:1209` | at least 8 level / device-level events in one second | |
| `ses:307` | cancel while transcribing, under 500 ms | |
| `ses:946`, `ses:966` | exit within 1 s of a signal or `stop --now` | |
| `src/session/tests.rs:995` | `cancel_at_once`: cancelled within 1 s (9 callers) | |
| `src/audio/capture.rs:647` | at least 6 level events in about a second | |
| `cfg:646`, `cfg:1624`, `cfg:1659` | a download cancel ends within 1 s | |
| `mt/engine.rs:272`, `mt/engine.rs:314` | voice-detection cancel under 2 s; inference cancel under 60 s (model-test, which blocks pull requests on its paths) | |

Each push test keeps what it checks besides speed (the outcome, the order of events) with a hang ceiling; the
time becomes a nightly metric (decision 4).

### (b) Correctness tests that race the clock: 33 sites, fixed

| Where | Race | Fix |
|---|---|---|
| `svc:704` | sleeps 300 ms, then expects the files gone | poll with the hang ceiling |
| `svc:855` | idle exit timed from after the subscribe, so a slow connect makes it look early | time from before the connect |
| `ses:194` | a level event read 250 ms after Stop counts as late | order: no level event after the `transcribing` state event |
| `ses:308`, `ses:1216`, `ses:1242` | "nothing arrives within 300 / 500 ms" | barrier: a request whose reply must come after |
| `ses:761` | `start` waits between 15 and 15.9 s | a gate that never opens; assert the "starting" answer; the 15 s wait read from test mode so the test takes a second |
| `src/session/tests.rs:294` | sleeps 200 ms and expects `starting` from a 400 ms mic | gate the mic's opening |
| `src/audio/capture.rs:670`, `:687`, `:885`, `:900` | stall and first-audio watches of 100 to 300 ms against real time | fake clock: the capture worker reads time through a `Clock` the tests drive |
| `src/audio/capture.rs:820`, `:626` | `recorded_ms` after two 300 ms sleeps; a level count bounded by elapsed time | the same fake clock |
| `cfg:240` | `models.install` returns within 500 ms | the fixture holds the body until the reply has arrived |
| `cfg:256` | progress-report bound from elapsed time | fake clock in the throttle |
| `cfg:639`, `cfg:1616` | sleep 500 ms "until the download waits" before the cancel | wait for the fixture or proxy to report the request |
| `scripts/dev.test.ts:82` | sleeps 200 ms before `reap` | poll `/proc/<pid>/environ` until the variable shows |
| `j/helpers.ts:206`, `j/paste.journey.ts:132`, `:151`, `j/settings.journey.ts:48`, `:429`, `:681` | sleep 500 ms "until the popup takes the keyboard" | the popup writes a focus marker to its mod text; wait for it |
| `j/slot.journey.ts:144`, `:166`, `:306`, `:320` | sleep 1.5 to 6.5 s, then "nothing changed" | the keeper counts its passes in the shared state; wait for the next pass |
| `j/setup.journey.ts:669`, `:675` | keys 1.5 s apart, then Esc | wait for the state each key leads to |
| `j/dictate.journey.ts:16`, `:24` | a 400 ms `delay_ms` holds "Transcribing" for its picture | an `until` gate the next step releases, as #73 and #80 did |

### (c) Hang ceilings: 28, kept and made large

Rust: `src/variant.rs:616` (5 s), `src/sink/herdr/conn.rs:537` (3 s), `src/sink/clipboard.rs:1229` (timeout
+ 2 s) and `:1243` (5 s), `src/serve.rs:236` (2 s), `src/session/tests.rs:829`, `:847`, `:1144` (2 s),
`src/audio/capture.rs:925` (5 s), `:930`, `:947`, `:954` (2 s), `src/transcribe/script.rs:763` (1 s against a
5 s delay), `cfg:1694`, `cfg:1729` (20 s), `cfg:1737` (4 s), `svc:1449` (15 s), `mt/engine.rs:297` (120 s).
TypeScript: `lib/herdr.test.ts:47`, `:100` (5 s), `lib/herdr.ts:95` `waitMs` (30 s), `lib/herdr.ts:125` settle
(60 s), `scripts/journeys/journey.ts:199` (10 s), `scripts/journeys/playwright.config.ts:22` (600 s),
`j/helpers.ts:127`, `:168` (10 s, 20 s), `lib/earful.ts:344`, `:348` (10 s, 3 s).

Rust tests get one `HANG` of 60 s, and every fake that hangs (`sleep 30`, a 5 s delay) hangs for an hour, so
the ceiling is the only bound and it never decides a passing run. Journeys raise `waitMs` to 60 s and the small
ones to it. A wait ends as soon as its state shows, so a passing run pays nothing; a minute is twice the longest
stall seen (#72, at 30 s).

#72's two remaining failures (sample "Greet", J1.3's key) hit the 30 s ceiling itself. They are a stall to find,
not a ceiling to tune; they stay in #72.

### Allowed as is: lower bounds timed from before their cause

`ses:445`, `ses:738`, `ses:1342`, `ses:1361`, `svc:958`, `svc:1258` (spacing from the service's own send
times), `src/session/tests.rs:300`, `src/transcribe/script.rs:713`, and the 5.5 s waits past
`RECONNECT_AFTER_MS` (`j/setup.journey.ts:170`, `:182`, `j/settings.journey.ts:52`). Load only makes them longer,
so they cannot fail on a slow machine. They get a `timing:` marker (decision 2).

## Goals / Non-Goals

**Goals:** no push fails because the machine is busy; the latency promises in the specs are still measured, every
night, with a history; a regression reaches a person as one issue.

**Non-Goals:** benchmarks of the mod or herdr-app; charts (the JSON history allows them later); performance
budgets for metrics no spec promises (they are tracked against their own history only); finding #72's stall.

## Decisions

### 1. The rule

A test in `just check`, `model-test` or a journey may wait on time only as a hang ceiling (`HANG`, `waitMs`) or as
a lower bound timed from before its cause. Everything else waits for an event, a gate, or a fake clock. "Fast
enough" is the nightly job's question.

### 2. `timing-check`

`scripts/check/timing.ts`, in `check_steps`. It reads Rust test code (`tests/` folders, and `src/` files from
their `#[cfg(test)]` line on), `*.test.ts`, and the journey files and their helpers. It reports:

- `timing.wall-clock`: `.elapsed()`, `Instant::now()`, `Date.now()` or `performance.now()`;
- `timing.sleep`: `thread::sleep`, `time::sleep` or `setTimeout(`;

unless the line uses `HANG` or `waitMs`, or it or the line above carries `// timing: <reason>`. `suppress-check`
gains the marker, so one without a reason fails. It is a line scan, not a parser: a little noise is cheaper
than a type-level rule, and the marker makes every exception visible in review (ADR 0002). It lands last, when
the fixes have left it green.

### 3. Fake clocks and gates

- Engine and session tests: `#[tokio::test(start_paused = true)]` (tokio's `test-util`, a dev-dependency feature)
  where the code waits on tokio time.
- The capture worker runs on its own thread with `Instant`; it gets a small `Clock` (real in the service, stepped
  in tests).
- Gates: Earful's test scripts already have `open_until` and `until` files; the download fixtures get a "request
  seen" signal and a held body.

### 4. What the nightly job measures

One run of `modules/earful/tests/perf/` (a cargo test target in release mode, behind `EARFUL_PERF=1`, as
`tests/models/` is behind `EARFUL_MODEL_TEST=1`) prints one JSON line per metric. Five runs; the median is kept,
with the spread.

| Metric | How | Budget from the spec |
|---|---|---|
| `state_publish_ms` | change to send, from the service's send times | 250 |
| `start_to_recording_ms` | `dictation.start` to `recording`, test-mode mic | 500 |
| `stop_to_transcribing_ms`, `level_stop_ms` | Stop to the state event; to the last level event | 250 |
| `stop_to_text_ms.{tiny,base}` | Stop to `event.result`, real model, `speech.wav` | none, trend |
| `cancel_ms.{recording,transcribing,download}` | cancel to `cancelled` | 1000 |
| `level_rate_hz` | level events a second while recording | 8 to 12 |
| `model_load_ms.{tiny,base}` | load into the engine, file in page cache | none, trend |
| `rtf.{tiny,base}` | transcription time / audio length, each fixture | none, trend |
| `rss_peak_mib` | service `VmHWM` after a base transcription | none, trend |
| `binary_bytes` | the release `earful`, stripped | none, trend |
| `service_start_ms` | `service connect` with no service to accepting requests | 2000 |
| `exit_ms` | `stop --now` to exit | 1000 |

### 5. Runner (owner's choice)

**Recommended: GitHub's standard `ubuntu-24.04`**, the runner every other job uses: free for a public repo and
in the same Nix environment (ADR 0019). Its machines differ, so each result records the CPU model and image
version, and a night is compared only with nights on the same CPU model. Alternatives: a larger hosted runner
(steadier, paid per minute); a self-hosted one (steadiest, but it runs a public repo's code on our machine, and a
busy agent machine is the noise this change removes).

### 6. History (owner's choice)

**Recommended: an orphan branch `perf-data`**, one file a night, `nights/<date>-<sha7>.json` (about 2 KB). It
keeps every night for good, anyone can read or plot it with `git`, and the baseline is a `git fetch` of one
branch. Workflow artifacts would need no write token, but they last at most 90 days and the baseline would
download 14 artifacts through the API each night. Only the job that saves the night gets `contents: write`;
`main` and the tags stay protected by their rulesets.

### 7. Regression rule

- Baseline: the median of the last 14 saved nights on the same CPU model; no comparison with fewer than 5.
- A metric regresses when tonight's median is worse than the baseline by more than its tolerance (20% for times,
  5% for sizes and memory) and by more than a floor (5 ms, 256 KiB), so tiny values do not trip it.
- Over its spec budget counts as a regression too.
- It is reported when it holds two nights in a row, so one noisy night opens nothing.

### 8. What a person sees

- Every night: the job summary, one table of metric, tonight, baseline, change and budget.
- On a regression: one open issue labelled `performance` (`scripts/ci-issue.ts`, extended with a body): the
  table of the regressed metrics, the commits since the last good night, and how to reproduce
  (`just perf-run`). A further night comments on it; a night back within tolerance comments "back to normal".
  A person closes it.
- Nothing else: the workflow is not in the `required` job and blocks no push or merge.

### 9. Cost

Nightly, and skipped when `main` has not moved since the last saved night (as `journey-nightly-run` does). The
release build and the models come from caches shared with `model-test`. About 25 minutes a night, `timeout-minutes:
45`: about 12 hours of free runner time a month.

## Risks / Trade-offs

- [Hosted runners are noisy] → median of five, same CPU model only, tolerance plus floor, two nights in a row.
- [A slow regression creeps under the rolling baseline] → the spec budgets are absolute; the history shows the
  trend.
- [Moving a speed check out of `just check` lets a slow change merge] → it is caught within a night and named in
  the issue with the commits since the last good night.
- [`timing-check` is a line scan] → noise is answered with a marker and a reason, reviewed in the diff.
