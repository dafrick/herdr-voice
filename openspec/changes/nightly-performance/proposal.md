# Proposal

## Why

The pre-push hook and CI run `just check`, and some of its tests pass or fail on how long something took. On a
loaded machine they fail although nothing is wrong, and each false failure blocks a push: #50 (state interval),
#62 (capture stop), #72 (journeys under load, still open), #73 (J1.2 Starting), #80 (J1.4 unplugged mic), and
before them #14, #34, #41 and #52. The owner decided: "We shouldn't have timing checks. Block every push. Let's
think about a different way to assess performance regularly, maybe on a nightly basis."

## What Changes

- **The rule.** No check that can block a push asserts elapsed time. Tests wait for events, gates or a fake clock.
  A timeout that only stops a hung test is allowed, as a generous ceiling. A new `timing-check` enforces it.
- **Clean-up of today's tests** (inventory in design.md): 17 speed assertions leave the push-blocking tests for
  the nightly job; 33 places where a correctness test races the clock get an event, a gate or a fake clock;
  28 hang ceilings are raised to one shared value.
- **A nightly performance job** on GitHub Actions measures what the specs promise (state publish, start to
  recording, Stop to text, cancel, model load, real-time factor for tiny and base, peak memory, binary size,
  service start). Each metric is the median of five runs. Results are kept as JSON on a `perf-data` branch, and
  each night is compared with the median of the last 14 nights. A regression opens or updates one issue labelled
  `performance`. The job never blocks a push or a merge.

## Capabilities

### New Capabilities

- `repo/performance-checks`: no push-blocking timing assertions, and the nightly performance job.

### Modified Capabilities

None. (The latency promises in Earful's specs stay as they are; only where they are checked moves.)

## Impact

- Changed: tests in `modules/earful/` (unit, `tests/*.rs`, `tests/models/`), `scripts/dev.test.ts`,
  `scripts/journeys/lib/herdr.test.ts`, the herdr-voice journeys and helpers, `justfile` (`check_steps`).
- New: `scripts/check/timing.ts`, `modules/earful/tests/perf/`, `scripts/perf.ts`, `.github/workflows/perf.yml`,
  the `perf-data` branch, the `performance` label.
- CI cost: one job a night of about 25 minutes on a standard runner, skipped when `main` has not moved.
- The owner decides where the history lives and which runner it uses (design 5 and 6).
