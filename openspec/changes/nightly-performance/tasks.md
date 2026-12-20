# Tasks

One pull request per numbered task unless it says otherwise. Each starts with a failing test, or, for a race, with
a reproduction under load (`stress-ng --cpu 16`, as #62 did) that fails before and passes after.

## 0. Owner

- [ ] 0.1 Choose the runner (design 5) and where the history lives (design 6); the recommendations stand unless
  changed here

## 1. Correctness tests stop racing the clock (design inventory (b) and (c))

- [ ] 1.1 Earful's shared `HANG` ceiling (60 s) and `wait_until(HANG, …)` in `tests/common` and the unit tests;
  the 18 Rust ceilings of (c) move to it, and each hanging fake hangs for an hour. Check, by removing each
  timeout in the code under test, that its test still fails (at the ceiling)
- [ ] 1.2 A `Clock` for the capture worker; the six capture tests of (b) run on a stepped clock. Failing first: a
  test that steps the clock past the stall window without delivering audio and expects `Lost`
- [ ] 1.3 Paused tokio time and gates in `src/session/tests.rs` (the 200 ms sleep at `:294`) and in the download
  tests (`cfg:240`, `:256`, `:639`, `:1616`: a "request seen" signal and a held body in `fixture_http`)
- [ ] 1.4 `service.rs` and `sessions.rs`: poll instead of `svc:704`'s sleep, the idle exit timed from before the
  connect, level events ordered by the `transcribing` event, barrier requests for the three "nothing arrives"
  windows, and a test-mode wait for `ses:761`
- [ ] 1.5 TypeScript: `scripts/dev.test.ts:82` polls `/proc`; journey ceilings to 60 s (`waitMs` and the small
  ones of (c)); `herdr.test.ts` asserts the error, not the time
- [ ] 1.6 Journeys: the popup's focus marker (six 500 ms sleeps), the keeper's pass count (four in
  `slot.journey.ts`), state waits in `setup.journey.ts:669`/`:675`, and `until` gates in `dictate.journey.ts`.
  Run each touched journey ten times at a load above 10

## 2. Speed checks move to a nightly measurement (design inventory (a), decision 4)

- [ ] 2.1 `modules/earful/tests/perf/` behind `EARFUL_PERF=1` and `just perf-run`, with the test-mode metrics:
  state publish, start to recording, Stop to transcribing, level stop and rate, cancels, service start, exit.
  Test first: each metric prints one valid JSON line. In the same pull request the matching (a) assertions leave
  `service.rs`, `sessions.rs`, `config_models.rs`, `src/session/tests.rs` and `src/audio/capture.rs`; the tests
  keep their outcome and order checks
- [ ] 2.2 Real-model metrics: model load, real-time factor and Stop to text for tiny and base on the fixtures,
  peak memory, and the inference cancel; `mt/engine.rs:272` and `:314` lose their time bounds
- [ ] 2.3 Binary size of the stripped release `earful`

## 3. The nightly job

- [ ] 3.1 `scripts/perf.ts` compare: medians, baseline, tolerance and floor, budgets, two nights in a row. Tests
  first with fixture histories: fewer than 5 nights, another CPU model, one night over, two nights over, under
  the floor, a budget broken, back to normal
- [ ] 3.2 `scripts/ci-issue.ts` takes a body (the table and the commits since the last good night) and the "back to
  normal" comment; tests with a fake `gh`
- [ ] 3.3 `.github/workflows/perf.yml` and `just perf-report`: nightly and by hand, skipped when `main` has not
  moved; the history saved per design 6, only that job with `contents: write`; `actions-check` and zizmor clean;
  not in the `required` job
- [ ] 3.4 Dispatch it once by hand on `main` and link the first night's summary in the pull request

## 4. The check

- [ ] 4.1 `scripts/check/timing.ts` and `timing-check` in `check_steps` (design 2), with failing fixtures for
  each rule, a marker without a reason (`suppress-check`), and a hang ceiling that passes; `timing:` markers on
  the allowed lower bounds; one line in CONTRIBUTING's "Commands" pointing to the rule

## 5. Archive

- [ ] 5.1 Tick this task and run `openspec archive nightly-performance --yes`, in a pull request of its own
