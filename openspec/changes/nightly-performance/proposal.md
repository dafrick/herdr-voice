# Proposal

## Why

The pre-push hook and CI run `just check`. Some of its tests pass or fail on how long something took, so on a
loaded machine they fail although nothing is wrong, and each false failure blocks a push. It has happened in #50
(the state interval), #62 (capture stop), #72 (journeys under load, still open), #73 (J1.2 Starting) and #80 (J1.4
unplugged mic), and before them in #14, #34, #41 and #52.

The owner decided: "We shouldn't have timing checks. Block every push. Let's think about a different way to assess
performance regularly, maybe on a nightly basis."

## What Changes

- **The rule.** No check that can block a push depends on elapsed time. Tests wait for events, gates, barriers
  or a fake clock. Two uses of time remain allowed:
  - a hang ceiling, one per suite and never lower than today's;
  - a lower bound whose mark is taken before the timer under test starts.

  Shared test helpers take no time limit. A new `timing-check` enforces the rule. It lands first, as a ratchet
  of per-line fingerprints that fails on any new finding and whose allowlist only shrinks.
- **Clean-up of today's tests**, inventoried in design.md:
  - 18 speed assertions move to the nightly measurement, each only after the nightly job records its metric;
  - the races are fixed by pattern: short limits passed to helpers, product timers that tests must beat,
    "nothing arrives" windows, fixed sleeps, real-time clocks inside the code under test, and real-time audio in
    journeys;
  - about 40 hang ceilings are raised to one ceiling per suite.
- **Nightly performance from two sources, in one history.**
  - **The owner's machine is the gate.** A systemd timer runs the measurement on a reviewed commit of `main`.
    The results reach GitHub signed with the machine's SSH key, through a dispatch-only ingest workflow that
    accepts only the owner, `main` and a strict schema. A regression confirmed there opens one `perf-regression`
    issue per metric, and Earful's release check refuses to release while such an issue is open.
  - **GitHub's `ubuntu-24.04` runner is information only.** Its numbers are shown alongside the owner's and never
    open or gate an issue.
  - **Storage.** Results are workflow run artifacts, kept for 90 days. No job writes to the repo.
  - **Silence.** Missed or invalid nights neither pass nor fail the gate. The next morning a scheduled GitHub
    workflow opens or updates one "Nightly performance run missing" issue, assigned to the owner. After one or two
    missed nights the release check warns. After three in a row it refuses. The next valid night clears both.
  - Nothing here blocks a push or a pull request.

## Capabilities

### New Capabilities

- `repo/performance-checks`: no push-blocking timing assertions, the nightly measurement, its gate on Earful
  releases, and the reporting around it.

### Modified Capabilities

None. The latency promises in Earful's specs stay as they are; only where they are checked moves.

## Impact

- **Changed:**
  - tests in `modules/earful/`: unit tests, `tests/*.rs`, `tests/common`, `tests/models/`;
  - `modules/clerical/tests/rules.rs` and `modules/earful/clerical.toml`;
  - `scripts/dev.test.ts`, `scripts/journeys/` (its tests and the ceilings), the herdr-voice journeys and helpers;
  - Earful's capture worker and test source (a `Clock`) and its test-mode script (new gates);
  - `scripts/release.ts` (the gate) and `justfile`.
- **New:**
  - `scripts/check/timing.ts` and `scripts/check/timing-allow.json`, the allowlist that is temporary;
  - `modules/earful/tests/perf/`;
  - `scripts/perf.ts` and `scripts/perf/`, which holds the machine's script, its systemd units, `machines.json`
    and the setup README;
  - `.github/workflows/perf.yml` and `perf-ingest.yml` and `perf-watch.yml`;
  - the labels `perf-regression`, `perf-missing`, `perf-noisy` and `perf-job`.
- **The owner:** sets up the machine and creates its fine-grained token.
- **CI cost:** one GitHub job a night, skipped when `main` has not moved, plus one small ingest run a night.
