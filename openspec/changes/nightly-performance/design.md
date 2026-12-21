# Design

## Context

`just check` runs on every push (pre-push hook) and in CI. Some of its tests and journeys depend on time in one
of three ways. They assert that something is fast. They race a timer. Or they stop a hung test. Only the last kind
belongs there. Every flake so far happened under load:

- #50: 20 failures in 200 stressed runs before #62 fixed it.
- #62's capture-stop tests: 100 failures in 100 runs at a load of 25 to 35.
- #14, #34, #41, #52.
- J1.2 (#73) and J1.4 (#80).
- #72, still open: sample "Greet" and J1.3 run into the 30 s ceiling at a load of 6 to 10.

The inventory is taken from main at 18bfcd6. Path abbreviations:

| Short | Path |
|---|---|
| `E/` | `modules/earful/crates/earful/` |
| `svc` | `E/tests/service.rs` |
| `ses` | `E/tests/sessions.rs` |
| `cfg` | `E/tests/config_models.rs` |
| `common` | `E/tests/common/mod.rs` |
| `mt/` | `modules/earful/tests/models/` |
| `j/` | `modules/herdr-voice/tests/journeys/` |
| `lib/` | `scripts/journeys/lib/` |

### (a) Speed assertions: 18, all move to the nightly job

| Where | What it asserts | Flaked |
|---|---|---|
| `svc:1196` | a state change goes out at most 100 ms late (3 callers) | #50, #62 |
| `svc:715` | `service connect` starts the service in under 3 s | |
| `svc:1549` | a connect while the old service stops takes under 3 s | |
| `svc:1566` | a pre-hello connection closes in under 2 s (the 500 ms lower half stays) | |
| `ses:168` | `recording` within 750 ms | |
| `ses:183`, `ses:1209` | at least 8 level or device-level events in one second | |
| `ses:307` | a cancel while transcribing takes under 500 ms | |
| `ses:946`, `ses:966` | the service exits within 1 s of a signal or `stop --now` | |
| `E/src/session/tests.rs:995` | `cancel_at_once`: cancelled within 1 s (9 callers) | |
| `E/src/audio/capture.rs:647` | at least 6 level events in about a second | |
| `E/src/audio/monitor.rs:282` | after 550 ms, both devices are open and at least 4 levels were seen | |
| `cfg:646`, `cfg:1624`, `cfg:1659` | a download cancel ends within 1 s | |
| `mt/engine.rs:272`, `mt/engine.rs:314` | the voice-detection cancel takes under 2 s and the inference cancel under 60 s (model-test blocks pull requests on its paths) | |

Each push test keeps the checks that are not about speed, such as the outcome and the order of events. Its time
becomes a nightly metric (decision 5). The assertion is removed only after the nightly job records that metric
(tasks).

### (b) Races with the clock: fixed by pattern

**B1. Short limits passed to shared helpers.**

- `common:97` (`serve`, 5 s), `common:244` (`connect_hello`, 2 s) and `common:258` (`call`, 2 s) cap every RPC in
  `svc` and `ses`.
- About 150 call sites pass 250 ms to 5 s to the helpers. The grep finds 165, a few of which are recording
  lengths. The helpers are `recv`, `until_state`, `until_event`, `idle`, `ended`, `closes`, `wait_exit`,
  `wait_for`, `wait_until`, `device_levels`, `finish_within` and `events_within`. Examples: `ses:256` (3 s),
  `ses:641` (2 s), `svc:264` (1 s), `E/src/session/tests.rs:255` (250 ms), and about 25 more `wait_until(2–5 s)`
  in that file.
- There are 14 `recv_timeout` calls, plus `lib/herdr.test.ts:47` and `:100`.

**Fix:** helpers take no limit. They all wait up to the shared hang ceiling (decision 2). A test that wants to
show that nothing arrives uses a barrier (B3), not a short wait.

**B2. Product timers that a passing test has to beat.**

- `HELLO_TIMEOUT` (500 ms) applies to every `connect_hello`.
- `svc:317` sleeps 100 ms against that same 500 ms.
- `write_timeout` is 500 ms (`svc:1404`).
- The download stall windows are 500 ms (`cfg:665`, `cfg:1676`) and so is the default `test_fetch`.

**Fix:** tests set every product timer to the hang ceiling through `Options` or `Fetch`, except in the one test
about that timer. Such a test either runs on a fake clock, or the timer firing is its expected outcome and the
fixture gives the service nothing to beat. For example, the stall tests use a fixture that stops sending, so
load can only make the cut come later. `svc:317` sets a hello timeout far above its 100 ms.

**B3. "Nothing arrives within N ms" windows.**

- `svc:1055`, `svc:1281`, `svc:1308`, `svc:1360`, `svc:1392`, `svc:1599`
- `ses:268`, `ses:308`, `ses:1216`, `ses:1242`, `ses:1259`
- `E/tests/device_tests.rs:176`
- `E/tests/herdr_sink.rs:279`, `:409`, `:432`, `:554`, `:592`
- `E/src/sink/clipboard.rs:1035`, `:1048`

**Fix:** a barrier. After the moment of interest, the test sends a request on the same connection. It then
asserts that no unwanted event came before the reply. This holds because each connection writes its events and
replies in the order they were queued, one queue per connection, and a hub test pins that ordering. So an event
that the service produced before it handled the request is read before the reply.

Periodic events are not tied to any one request. They need their own argument at each site:

- At `ses:1216`, the other client sends its barrier only after the first client has read a device event. Any
  event meant for the other client was queued at the same publish, so it would come before that barrier's reply.
- At `ses:1242`, the existing order check already proves that the first test's `ended` comes before the second
  test's first event. The 500 ms window goes. In its place, a `monitor.rs` test on the fake clock checks that a
  test sends nothing after its `ended`.

The same reasoning is written next to every barrier. A site where it does not hold uses a gate instead.

**B4. Fixed sleeps before a check.**

| Where | Race | Fix |
|---|---|---|
| `svc:704`, `svc:752` | sleep 300 ms, then expect the files gone or one `serve` left | poll with the hang ceiling |
| `svc:1606`, `svc:1618` | sleep 100 ms after a drop, then connect into the freed slot | poll the hub's connection count |
| `ses:999` | sleeps 300 ms, then expects the dictation over | wait for the `returned` outcome in `earful last` |
| `E/src/session/tests.rs:294` | sleeps 200 ms and expects `starting` from a 400 ms mic | a gate on the mic's opening |
| `E/src/audio/monitor.rs:345` | sleeps 250 ms, then expects one device open | wait for the open count |
| `E/tests/device_tests.rs:196`, `:226` | sleep 300 or 100 ms against a 400 ms open | gates on the fake devices' opening |
| `E/tests/herdr_sink.rs:240` | sleeps 500 ms "until readline turns bracketed paste on" | the fake shell prints a marker once its mode is set; wait for it |
| `E/tests/x11_clipboard.rs:126`, `:283` | `text()` gives up after 500 ms; a 1500 ms sleep | wait up to the ceiling; poll for the owner |
| `E/src/sink/clipboard.rs:957` | clears after 600 ms, sleeps 1500 ms | wait for the serving tool to exit |
| `scripts/dev.test.ts:82` | sleeps 200 ms before `reap` | poll `/proc/<pid>/environ` |
| `scripts/journeys/sandbox/sandbox.test.ts:25–41` | shell `sleep 0.1`, `0.3`, `0.7` race the child's `sleep 0.5; exec` | the child blocks on a FIFO before `exec`; the test checks, opens the FIFO, then polls `/proc/<pid>/cmdline`; it polls for the zombie |

**B5. The clock inside a test's own subject.**

- `E/src/audio/capture.rs:670`, `:687`, `:885`, `:900`: the stall and first-audio watches.
- `E/src/audio/capture.rs:820`: `recorded_ms` after two sleeps.
- `E/src/audio/capture.rs:626`: a level count bounded by elapsed time.
- `cfg:240` (install returns within 500 ms) and `cfg:256` (the progress throttle bound).
- `cfg:639` and `cfg:1616`: a 500 ms sleep before the cancel.

**Fix:** decision 3 covers the fake clock, the held body and the "request seen" signal.

**B6. Real-time audio and limits in journeys.**

| Where | Race | Fix |
|---|---|---|
| `j/dictate.journey.ts:16`, `:24` | a 400 ms `delay_ms` holds "Transcribing" for its picture | an `until` gate, as #73 and #80 did |
| `j/problems.journey.ts:162` | 12 s of real audio, then `at_end: "lost"`; `recording-usb` must land first | `audio.until`: the end of the file waits for a gate |
| `j/limits.journey.ts:54` | `limit_s = 32` races its countdown check | the test-mode script holds the limit's last 30 s behind a gate |
| `j/helpers.ts:206`, `j/paste.journey.ts:132`, `:151`, `j/settings.journey.ts:48`, `:429`, `:681` | 500 ms "until the popup takes the keyboard" | the popup writes a focus marker to its mod text; wait for it |
| `j/slot.journey.ts:144`, `:166`, `:306`, `:320` | 1.5 to 6.5 s, then "nothing changed" | the keeper counts its passes in the shared state; wait for the next pass |
| `j/setup.journey.ts:669`, `:675` | keys 1.5 s apart | wait for the state each key leads to |

**B7. Three more fixes.**

- `svc:855`, idle exit: the mark is taken after `env.serve()`, but the idle timer started inside the service
  (`E/src/server.rs:450`). A slow start therefore makes the close look early. The mark moves to before
  `env.serve()`. It is then taken before the timer starts, which is the lower-bound rule (below), so load can
  only make the wait longer.
- `ses:761`, the start wait: the upper bound goes. The 15 s wait comes from test mode, set to 1 s. The test
  asserts the "starting" answer, plus a lower bound marked before the command.
- `modules/clerical/tests/rules.rs:30`: every fixture run gets `timeout = 1`. Fixtures that are not about the
  timeout get the ceiling. The timeout fixture runs a command that blocks forever, so the timeout is its only
  way to end.

### (c) Hang ceilings: kept, never lowered

**Rust**

| Where | Ceiling |
|---|---|
| `E/src/variant.rs:616` | 5 s |
| `E/src/sink/herdr/conn.rs:537` | 3 s |
| `E/src/sink/clipboard.rs:1229` | timeout + 2 s |
| `E/src/sink/clipboard.rs:1243` | 5 s |
| `E/src/serve.rs:236` | 2 s |
| `E/src/server.rs:1359` | 1 s |
| `E/src/server.rs:1690` | 50 polls of 20 ms |
| `E/src/session/tests.rs:829`, `:847`, `:1144` | 2 s |
| `E/src/audio/capture.rs:925` | 5 s |
| `E/src/audio/capture.rs:930`, `:947`, `:954` | 2 s |
| `E/src/transcribe/script.rs:763` | 1 s, against a 5 s delay |
| `E/tests/device_tests.rs:149`, `:163`, `:232`, `:237`, `:256` | 1 to 5 s |
| `E/tests/herdr_sink.rs:266` | 15 s |
| `E/tests/x11_clipboard.rs:51`, `:208`, `:217`, `:234` | 3 to 10 s |
| `cfg:1694`, `cfg:1729` | 20 s |
| `cfg:1737` | 4 s |
| `svc:1449` | 15 s |
| `mt/engine.rs:297` | 120 s |

**TypeScript and config**

| Where | Ceiling |
|---|---|
| `lib/herdr.test.ts:47`, `:100` | 5 s |
| `lib/herdr.ts:95` (`waitMs`) | 30 s |
| `lib/herdr.ts:125` (settle) | 60 s |
| `scripts/journeys/journey.ts:199` | 10 s |
| `scripts/journeys/playwright.config.ts:22` | 600 s |
| `j/helpers.ts:127`, `:168` | 10 s, 20 s |
| `lib/earful.ts:344`, `:348` | 10 s, 3 s |
| `modules/earful/clerical.toml:7` (`cli-check`, per command) | 10 s |

**Fix:** one ceiling per suite, never below today's value.

- Earful's tests get `HANG = 60 s`.
- The model tests get `MODEL_HANG = 300 s`, which covers a cold model load on CI and stays above
  `mt/engine.rs:297`'s 120 s.
- Journeys raise `waitMs` to 60 s, and the small journey ceilings move up to it. The 600 s test timeout and the
  60 s settle stay.
- `cli-check` gets 60 s.

A wait ends as soon as its state shows, so a passing run never pays for the ceiling. The fakes behind the
"hanging" tests (`sleep 30`, a 5 s delay) block forever, so the ceiling is the only bound. They run in their own
process group, and the test's scratch guard kills that group on drop, so a failed or aborted run leaves no
process behind.

#72's two stalls (sample "Greet", J1.3's key) run into the ceiling itself. They are a stall to find, not a
ceiling to tune, so they stay in #72.

### Allowed: lower bounds marked before their timer starts

A test may assert "at least N ms" when its mark is taken before the timer under test starts. Load then only makes
the measured time longer. These qualify:

- `ses:445`, `ses:738`, `ses:1342`, `ses:1361`, `svc:958`, `svc:1566` (the lower half), `svc:855` after B7
- `svc:1258`, which checks spacing from the service's own send times
- `E/src/session/tests.rs:300`, `E/src/transcribe/script.rs:713`

The 5.5 s journey sleeps past `RECONNECT_AFTER_MS` (`j/setup.journey.ts:170`, `:182`,
`j/settings.journey.ts:52`) are safe from the other side: they start after `connectedAt` is set. Each of these
sites gets a `timing:` marker (decision 4).

## Goals / Non-Goals

**Goals:**

- No push fails because the machine is busy.
- The latency promises in the specs are still measured every night.
- One steady machine gates Earful's releases on performance.
- Each regression reaches a person as one issue.
- Nothing here can block a push or a pull request.

**Non-Goals:**

- benchmarks of the mod or of herdr-app;
- history beyond 90 days, or charts: that would need a database, which is out of scope;
- budgets for metrics no spec promises (those are tracked against their own history);
- finding #72's stall.

## Decisions

### 1. The rule

A test in `just check`, in the model tests or in a journey may depend on time in only two ways:

- a wait up to its suite's hang ceiling;
- a lower bound whose mark is taken before the timer under test starts.

Every other wait is on an event, a gate, a barrier or a fake clock. Whether something is fast enough is a question
for the nightly job.

### 2. Helpers take no limit

The Rust helpers in `common`, in `E/src/session/tests.rs` and in the capture tests all wait up to `HANG`, and
`HANG` is the only `Duration` they accept. The journey helpers wait up to `waitMs`. A caller cannot pass a short
limit, which also leaves the lint far fewer lines to check.

### 3. Fake clocks and gates

- **Paused tokio time** (`start_paused = true`; tokio's `test-util` as a dev-dependency feature) only in tests
  where every wait is on tokio time. When paused, tokio jumps the clock forward whenever the runtime is idle. If a
  std thread works meanwhile, a deadline fires at once. So the session tests, whose fake mic runs a
  `std::thread` (`E/src/session/tests.rs:67`), use gates instead.
- **A `Clock` for capture.** Both the capture worker and the test source (`FileSource`) read time from it. That
  covers the worker's poll wait, `Pace::RealTime` and `first_audio_after`. The service uses the real clock. Tests
  use a stepped clock, so the source delivers audio only when the test steps it, and the worker waits on the
  clock rather than calling `thread::sleep`.
- **Gates.** Earful's test scripts already have `open_until` and `until`. `audio.until` and a gate on the limit
  countdown are added. The download fixtures get a "request seen" signal and a held body. The fake devices get
  open gates.

### 4. `timing-check`

`scripts/check/timing.ts` runs in `check_steps`. It reads test code:

- Rust under `tests/`, and every `src/` file from its `#[cfg(test)]` line on;
- `*.test.ts`;
- the journey files and their helpers.

It reports each match with `file:line: rule: message`:

| Rule | Matches |
|---|---|
| `timing.wall-clock` | `Instant::now`, `.elapsed()`, `Date.now()`, `performance.now()` |
| `timing.sleep` | any `sleep(` (also after `use std::thread::sleep`), `setTimeout(`, a shell `sleep <n>` inside a string |
| `timing.limit` | `Duration::from_*`, `SECOND`, `recv_timeout`, `timeout(`, `timeout_at`, `wait_timeout`, `set_read_timeout`, `set_write_timeout`, a numeric `timeout:` or `timeoutMs:` |

A line passes in any of these cases:

- The timing call's own argument is a ceiling (`sleep(HANG)`, `recv_timeout(HANG)`), outside strings and
  comments. A ceiling elsewhere on the line, or its declaration, exempts nothing.
- It carries `// timing: <reason>`, or that marker stands alone on the line above. A trailing marker covers
  only its own line. `suppress-check` gains this marker, so a marker
  without a reason fails.
- It is in a file the check lists as fake behaviour. The list is short and fixed: `E/tests/fixture_http/`,
  `E/tests/fixture_proxy/`, `E/src/audio/test_source.rs`, `modules/herdr-voice/tests/unit/fake-earful.ts` and
  `herdr-stubs.ts`. In these files a duration is what the fake does, not a limit on the test.

Rust scope also covers files declared by a test-only `mod x;`, `#![cfg(test)]`, and `cfg(all(test, …))`.
TypeScript scope is every TypeScript file under a `tests/` folder. It is a line scan, a lint rather than a proof:
an expression split over lines (`Instant` on one line, `::now()` on the next) is not seen. Ordering-only waits, such as `setup.test.ts:231` and `earful.test.ts:121`, get a marker.
Races that hide in a script's `delay_ms` are not syntax. Review catches those (ADR 0002).

**It lands first, in ratchet mode.** Today the rules find about 715 lines in 43 files. A committed file,
`scripts/check/timing-allow.json`, holds one fingerprint per finding.

- **The fingerprint.** It is the file, the rule, and the SHA-256 of the line after normalizing: trimmed, with runs
  of whitespace collapsed. Identical lines in one file also get an occurrence number. There is no line number, so
  moving code keeps a finding's fingerprint, but editing the line changes it.
- **What fails.** The check fails on a finding whose fingerprint is not in the file. That is a new finding, even
  when the same pull request removes another. It also fails on a listed fingerprint that is no longer found, so
  every clean-up pull request removes its entries in the same diff. Changing a listed `2 s` to `3 s` makes a new
  fingerprint, so the line has to be fixed, not tuned.
- **The end.** The last clean-up task deletes the file, and the ratchet mode with it. Exceptions after that are
  only inline markers.

The alternative was to land the check last. That leaves the many pull requests of the clean-up unguarded, and new
timing tests could arrive in the meantime. The ratchet blocks from day one, as ADR 0002 asks, and a code owner
reviews the file, which can only shrink.

### 5. What the nightly job measures

One run of `modules/earful/tests/perf/` prints one JSON line per metric. It is a release-mode cargo test target
behind `EARFUL_PERF=1`, as `tests/models/` is behind `EARFUL_MODEL_TEST=1`. A night is five runs, and the median
and spread of each metric are kept.

| Metric | How | Budget from the spec |
|---|---|---|
| `state_publish_ms` | change to send, from the service's send times | 250 |
| `state_burst_late_ms` | in a burst of changes, how late an event goes out after it is due (svc:1196) | 100 |
| `start_to_recording_ms` | `dictation.start` to `recording`, test-mode mic, read from `dictation.status` (the state event is held back by the interval) | 500 |
| `stop_to_transcribing_ms`, `level_stop_ms` | Stop to `transcribing`, read from `dictation.status` as for the start; to the last level event | 250 |
| `stop_to_text_ms.{tiny,base}` | Stop to `event.result`, real model, `speech.wav` | none, trend |
| `cancel_ms.{recording,transcribing,download}` | cancel to `cancelled` (the session's from `dictation.status`) | 1000 |
| `level_rate_hz`, `device_level_rate_hz` | events a second | 8 to 12 |
| `model_load_ms.{tiny,base}` | load into the engine, file in page cache: the first request after a preload less a warm one, the VAD loaded before, through the service's `Transcriber`, so any engine | none, trend |
| `rtf.{tiny,base}` | transcription time / audio length, each fixture | none, trend |
| `rss_peak_mib` | `VmHWM` of a fresh process that runs only the in-process service's base dictations | none, trend |
| `binary_bytes` | `earful` for linux-x86_64, built by the release build in `scripts/release.ts` | none, trend |
| `service_start_ms` | `service connect` with no service, until it accepts requests | 2000 |
| `exit_ms` | `stop --now` to exit | 1000 |
| `rtf.base.vulkan`, `stop_to_text_ms.base.vulkan` | as above, on the Vulkan device; only on a machine with a GPU, once `switch-to-transcribe-cpp` gives Earful one | none, trend |
| `cpu_calibration_ms` | a fixed integer loop; describes the machine, never a regression | none |

### 6. Two sources, one gate (owner's decision)

Each night has a **source**, keyed by machine id, and a night is only ever compared with earlier nights of the
same machine.

- **`owner-<id>`, the owner's machine: the gate.** It is reserved for this job, so its numbers are steady, and it
  has a GPU for the Vulkan metrics. Only its confirmed regressions open issues, and only those issues block a
  release (decision 9).
- **`github`, GitHub's standard `ubuntu-24.04` runner: information only.** It is free for a public repo and runs
  the same Nix environment (ADR 0019). Hosted machines vary, so each GitHub night records the CPU model, the image
  version and `cpu_calibration_ms`, and it is compared only with GitHub nights on the same CPU model. Its numbers
  appear in the job summary and next to the owner's in an open issue. They never open, close or gate one.

### 7. History: workflow run artifacts, 90 days (owner's decision)

- **Where nights are stored.** Each night is a `night.json` artifact of a workflow run, kept for 90 days
  (`retention-days: 90`). GitHub nights come from `perf.yml`. The owner's nights come from `perf-ingest.yml`
  (decision 10).
- **How the comparison reads them.** It lists and downloads earlier runs' artifacts through the API with
  `actions: read`.
- **No write access to the repo.** No branch holds results, and no job has `contents: write`.
- **Longer history** would need a database, which is out of scope.

### 8. Reference and regressions

**Reference.** A metric's reference is the median of its last 14 good, valid nights from the same source and CPU
model, taken from the 60 days before tonight (a night exactly 60 days back still counts). That leaves 30 days of
artifacts as margin before they expire. Values must be finite and at least 0, and are checked when a night is written. One that
slips through is a bug upstream: tonight's fails the comparison loudly, and an earlier night's is skipped and named
in the summary, so one bad artifact cannot break a metric for the 90 days it is kept. A value of 0 is real (`state_burst_late_ms` when nothing was late): with a reference
of 0, the floor alone decides, and the summary shows no change.

- A good night is a valid one on which that metric was neither suspect nor cleared by a re-run. Each night is
  judged against the reference of the nights before it, so every night of a step up is suspect, and none is good.
- When fewer than 5 good nights are left in the 60 days, the last reference is kept. A step up therefore never
  enters the reference while any night before it is still in the artifacts.
- Before there has been a reference, only the spec budget is checked.
- While an issue is open for a metric, its reference is frozen and written into the issue body, in a
  machine-readable block (decision 10a). Artifacts expiring therefore never lose it, and the slowdown cannot
  become the new normal. The frozen reference holds even when the CPU model changes: a person decides whether a
  new machine explains the change, by closing the issue.
- On a source that opens no issue (GitHub), the artifacts are the only memory. A step up that lasts longer than
  the 90 days they are kept becomes the reference once the nights before it are gone. GitHub is information only,
  so nothing gates on it.
- When a person closes the issue themselves, they accept the new numbers against the reference. The reference
  then starts again from the nights from the close's date on, that night included: it was measured before the
  close, and the close accepts it.
- A broken budget is never accepted by closing the issue: the budget is the spec, and the next two nights over it
  confirm it again. Only a pull request that changes the budget accepts it. A regression confirmed on its budget
  alone, before there is a reference, freezes no reference (`null` in the block). It recovers after two
  consecutive valid nights within the budget.

**Suspect.** A metric is suspect on a valid night when its median is worse than the reference by more than both
the tolerance and the floor, or when it breaks its spec budget:

| Kind | Tolerance | Floor |
|---|---|---|
| times | 10% | 5 ms |
| memory | 5% | 1 MiB |
| binary size | 1% | 64 KiB |
| rates (higher is better) | 10% | 0.5 Hz |
| ratios (real-time factor) | 10% | 0.01 |

**Confirmed** in one of two ways:

- The metric is suspect on two consecutive valid nights of the gate. Missing and invalid nights are skipped:
  they neither confirm nor reset.
- It is suspect again the same night, in a re-run on the owner's machine. The re-run measures the last good
  night's commit and tonight's, five runs each, interleaved. The machine starts it as soon as something is
  suspect, if it can finish in its night window. A slow night on its own therefore never gates.
- A re-run that is not slower clears the night, even when the night before was suspect too: the interleaved A/B
  is the better evidence. A re-run that lacks the metric counts as no re-run.

**Recovered.** A confirmed metric recovers after two consecutive valid nights within tolerance of its frozen
reference and within its budget.

### 9. What a person sees

- **The summary.** Every run's job summary has one table: metric, tonight, reference, change and budget, one
  column per source, with suspect and confirmed metrics marked.
- **A confirmed regression on the gate.** There is one gate machine; a second would need its own issues. One issue
  per metric, titled "Performance: `<metric>` regressed" and
  labelled `perf-regression`. Its body holds:
  - the frozen reference;
  - the nights since the regression began;
  - the A/B numbers when there was a re-run;
  - the commits between the last good night and the first bad one;
  - how to reproduce the measurement (`just perf-run`);
  - the GitHub numbers alongside.

  Each later night edits the body; no comment is posted. On recovery the job posts one comment and closes the
  issue.
- **The release check.** `release-publish earful` refuses while any `perf-regression` issue is open. This also
  covers its dry run. It says: "Earful is not released while a performance regression is open: #N
  `state_publish_ms` +18% on owner-1. Fix it, or close the issue to accept the new numbers." Closing the issue
  clears the block. A broken budget comes back two nights later (decision 8); its message says "Fix it, or change
  the budget in a pull request" instead. The mod's release is not gated, since it measures nothing of the mod and pins an Earful that
  has already been released.
- **A missed night, the next morning.** If the gate has no valid result for last night, one issue titled
  "Nightly performance run missing" opens, labelled `perf-missing` and assigned to `dafrick` so he is notified.
  Its text names the night and the reason when one is known:
  - no run arrived;
  - the machine was busy (with the busy check that tripped);
  - the run failed;
  - the payload was refused (with the check it failed).

  There is only ever one such issue. Each further missed night adds a comment to it, and the next valid night
  closes it with one comment. A `skipped: unchanged` night counts as valid.

  Detection: an invalid night or a refused payload is reported as soon as `perf-ingest.yml` handles it. "No run
  at all" cannot be reported by the machine, so `perf-watch.yml`, a scheduled GitHub workflow, looks every
  morning for each listed machine's night (decision 12).

- **Missed nights and the release check.**

  | Consecutive missed or invalid nights | The release check |
  |---|---|
  | 1 or 2 | prints a prominent warning that names the issue, and goes on |
  | 3 or more | refuses: "Earful is not released: no valid performance night from owner-1 on 2027-01-04, 01-05, 01-06. Get a valid night (see `scripts/perf/README.md`)." |

  The next valid night clears both, the warning and the block.

  The count is **derived from the artifacts**, not stored in the issue. It is the number of nights in the
  machine's window since its last valid night, starting from the first valid night recorded in `machines.json`
  (`since`), so a machine that has not started yet blocks nothing. The release check and `perf-watch.yml`
  compute it with the same function in `scripts/perf.ts`. The issue only shows the count. Artifacts cannot be
  edited, while an issue body can be edited by anyone with write access, and three nights are far inside the 90
  days.
- **A broken workflow.** One issue labelled `perf-job`, through `scripts/ci-issue.ts`.
- **Never** a blocked push or pull request. The workflows have no `pull_request` or `push` trigger and are not in
  the `required` job.

### 10. How the owner's machine runs and reports

**Recommended: a pull-based job.** A systemd timer runs `scripts/perf/nightly.sh`, as the dedicated user
`earful-perf` (decision 11), from a copy the user cannot write (a Nix store path in agentos): the clone is the
user's, and the code measured last night could have changed it. The unit is hardened (`NoNewPrivileges=`,
`ProtectSystem=strict` with only the job's state writable, `ProtectHome=`, `PrivateTmp=`), and no child of the job
(git, the builds, the measured code, `ssh-keygen`) has the token, its path or the credentials in its environment:
only `gh` gets the token. The night is dated by decision 12's rule, the window it starts in. The script works in
four steps:

1. **Picks a commit.** It fetches `origin/main` and takes the newest commit on which CI's own workflow (`ci.yml`)
   succeeded for the push to `main`. It asks the public API, which needs no token.
2. **Checks the commit.** The commit must be an ancestor of `origin/main`; otherwise the script stops. It checks
   out that commit in a clean worktree. If the gate's last night has the same commit, it reports a `skipped:
   unchanged` night, which counts as valid.
3. **Measures.** It checks that the machine is quiet (below), then runs `just perf-run` in the Nix dev shell,
   inside its own systemd scope.
4. **Signs and reports.** It signs the night with the machine's SSH key:
   `ssh-keygen -Y sign -n herdr-voice-perf`. It then dispatches `perf-ingest.yml` on `main` with three inputs:
   - `night`, the JSON;
   - `signature`, the armoured signature;
   - `machine`, the id.

   A night is a few KB, well inside GitHub's limit for dispatch inputs (65,535 characters in all).

### 10a. `perf-ingest.yml`: who sent it, and what it accepts

**Permissions.** The workflow has `permissions: {}` at the top level. Each job names only what it needs:

| Job | Permissions | What it does |
|---|---|---|
| `ingest` | `contents: read`, `actions: read` | verifies the night, then uploads `night.json` as its artifact |
| `report` | `actions: read`, `issues: write` | compares and updates the issues, from verified data only |

**Who sent it.** Every job runs only if both of these hold:

- `github.triggering_actor == 'dafrick'`;
- `github.ref == 'refs/heads/main'`, since a dispatch on another branch would run that branch's workflow file
  and scripts.

`ingest` then verifies the signature with `ssh-keygen -Y verify -n herdr-voice-perf`, against
`scripts/perf/allowed_signers`. That file is committed and has one entry per machine in `machines.json`. With
the signature, a stolen Actions token alone cannot inject a night, and neither can another collaborator or a
workflow token.

**What it accepts.** A JSON Schema, `scripts/perf/night.schema.json`, tested with failing fixtures:

- `additionalProperties: false` at every level;
- `schema` is a fixed version;
- `machine` must be an id from `machines.json`;
- `commit` is 40 lowercase hex;
- `night` is a date;
- `valid` is a boolean;
- `reason` is an enum (`busy-load`, `busy-pressure`, `busy-cpu`, `throttled`, `calibration`,
  `skipped-unchanged`, `run-failed`);
- `metrics` is a map whose keys come only from the fixed set of names in decision 5, each value an object of
  finite numbers within bounds (for example `0 ≤ ms ≤ 600000`, `0 ≤ rtf ≤ 100`, at most 5 runs);
- `cpu_model`, `image` and `token_expires` are strings of at most 64 characters, matching `[A-Za-z0-9 ._()@:-]`.

The commit must be on `main` (compare API), and CI's own workflow (`ci.yml`, whose `required` job the ruleset waits
for) must have succeeded on it for a push to `main` (`actions: read`): a check run merely named `required`, from any
app or a pull request, does not count. The night must be the machine's current or previous night (decision 12's
date rule), from a run's first attempt, and no night of the same machine and date may be stored already, so an old
run re-run, or a captured night sent again, is refused (`stale`, `duplicate`). A replay is not a missed night, so it
comments on no issue; a night really missed is still found by the watch. Every line of `allowed_signers` is
one literal machine id from `machines.json` (a principal is a pattern to `ssh-keygen`, so `owner-*` would let one
key sign as every machine), `namespaces="herdr-voice-perf"`, and one key; ingest stops otherwise. The validator
checks only own property names, so `constructor` or `__proto__` is an extra key like any other.
Anything else is refused. The run log names the failed check by its enum value (`signature`, `actor`, `ref`,
`schema`, `stale`, `duplicate`, `commit-not-on-main`, `commit-not-passed`) and never prints the payload's text.

**No injection.**

- `inputs.*` reach the scripts only through `env:`. They are never interpolated with `${{ }}` in `run:`, and
  zizmor enforces that. The validator is the first thing to read them, and nothing prints payload text to
  stdout, where a line such as `::stop-commands::` would be read as a workflow command.
- Issue bodies are rendered only from validated numbers, enums, dates and the commit, never from free text. The
  CPU model and image appear only in the job summary, inside a code span with backticks and newlines stripped.
- A refused payload is reported, in the missing-run issue, only by its enum reason.
- The frozen reference sits in a fenced block that starts with `perf-reference v1`. Its first line is the
  canonical JSON (keys sorted, no spaces) of the metric, the reference (`null` for a budget-only regression), the
  dates of the nights it came from, and `began`, the first night of the regression. Its second line is
  `sha256:` and the SHA-256 of that line. The report parses the block strictly. A block that is malformed, of
  another version, fails its hash, or is not exactly one for the issue's metric, is treated as missing, and the
  issue gets one comment saying so. The block is then written with no reference (`null`), never with one
  recomputed from the nights, which could by then be the slow numbers; such an issue does not recover by itself,
  and only a person closes it. A copy pasted into a comment is never read: only the body is. The markers the
  workflow leaves in its comments (to say a thing once) count only in comments by the workflow's bot or the
  owner, since anyone can comment on a public issue. The hash is
  unkeyed, so it detects accidental edits only. The trust boundary is who can edit the body: people with triage or
  write access, who could close the issue anyway, and the workflow's bot.

**What it reads.** The report, `perf-watch.yml` and the release check read only artifacts from
`perf-ingest.yml` and `perf.yml` runs with `head_branch == main` and an `event` of `workflow_dispatch` or
`schedule`, so a run on another branch cannot plant a night.

**The alternative, a GitHub self-hosted runner.**

- What it offers: no token on the machine at all, since a job gets an ephemeral one, and logs and artifacts in
  the usual place.
- Why not: the repo is public and belongs to a user account, and runner groups, which limit a runner to chosen
  workflows, exist only for organizations. A pull request can change a workflow to `runs-on` the runner. First-time
  contributors need approval, which is a weak guard. GitHub advises against self-hosted runners on public repos.
- What would make it safer: an ephemeral runner, under a dedicated user, with no secrets, triggered only by
  `schedule` and `workflow_dispatch`. Even then, every workflow change needs review for this one risk.

The pull-based job runs only reviewed code from `main`, and it never accepts work from GitHub.

**The machine's credential.** There are two options.

| Option | Token | Where the comparison runs | If the token is stolen |
|---|---|---|---|
| **A (recommended)** | fine-grained, this repo only, **Actions: write** | GitHub, in `perf-ingest.yml`, code from `main` | It cannot forge a night: that also needs the machine's signing key. It can delete perf artifacts, which then count as missed nights. Delete workflow runs, logs and artifacts of the repo. Cancel, re-run or dispatch workflows, enable or disable them (for example turn off CI, which stops merges until a person turns it back on). Dispatch only runs code already on a branch. It cannot push code, read secrets, approve, or publish a release: the publish jobs run only for a pushed tag. |
| B | fine-grained, this repo only, **Issues: write** | on the machine | Open, edit, close or comment on any issue, which also includes clearing the release block or rewriting the owner's issues. It cannot touch code, workflows or artifacts. The machine's nights would not be in run artifacts (artifacts can only be uploaded by a run), so history and comparison code would live on the machine. |

A is recommended. It keeps one history and one comparison, in reviewed code from `main`. The machine sends only
signed data, which is checked on arrival.

- **A stolen token alone.** It cannot forge a night or clear a regression. What it can do is visible and
  recoverable: delete run history, or disable workflows.
- **B.** A stolen token can rewrite any issue in the repo, including clearing the release block.
- **The signing key and the token together.** They let someone forge the machine's nights, and so open or clear
  a regression. Both live on the machine, under the dedicated user. The key never leaves it. The measured code
  runs as that user too, so it can read the key and the token file, and could tamper with the clone between nights
  (the script writes the clone's git config again and fetches a fixed URL each night). A separate measuring user
  (dafrick/agentos#39) closes all three.

The token reaches the script as a systemd credential (`LoadCredential=`, set by the agentos module) and expires
after a year. The machine reads the expiry date from the `github-authentication-token-expiration` response header and
sends it as `token_expires`. When fewer than 14 days are left, the job summary and the missing-run issue's
warning say so.

### 11. The owner's machine: setup and quiet nights

**The owner's machine is configured by his agentos NixOS repo** (dafrick/agentos#39), not by hand. That module
provides:

- the `earful-perf` system user and the clone;
- `earful-perf.service` and `earful-perf.timer`, at the start of the machine's window in UTC (`machines.json`),
  with `Persistent=false`, so a run missed while the
  machine was off is not made up just after boot, when the machine is busy;
- the token, through `LoadCredential=` from a secret;
- the signing key, generated on the machine at `/var/lib/earful-perf/sign`;
- a sleep inhibitor and the performance power profile during the window;
- no other jobs in the window.

**This repo ships `scripts/perf/nightly.sh`.** The script reads its inputs from the environment, so the module
sets them and the script assumes no layout:

- the token from `$CREDENTIALS_DIRECTORY/token`, or from `EARFUL_PERF_TOKEN_FILE` outside systemd;
- the signing key from `EARFUL_PERF_SIGN_KEY`;
- the machine id from `EARFUL_PERF_MACHINE`;
- the clone from `EARFUL_PERF_REPO`.

It fails with a clear message when any of them is missing. The repo's `earful-perf.service` and
`earful-perf.timer` are a reference only.

**`scripts/perf/README.md`** says three things:

- The owner's machine is set up by agentos (it points to dafrick/agentos#39).
- What a new machine needs in this repo: a pull request that adds `<machine> namespaces="herdr-voice-perf"
  <public key>` to `scripts/perf/allowed_signers`, and the machine to `machines.json`. To rotate a key, repeat
  that pull request.
- A manual fallback for other machines, as a numbered list: Nix with flakes, a dedicated user, the clone, the
  token file (mode 0600), `ssh-keygen -t ed25519 -N '' -f <key path>`, the environment variables above, and the
  reference units.

**Pausing** is the module's job: disable it in agentos, or stop the timer. A pause counts as a missed night, so
the next morning the missing-run issue says so. From the third missed night, releases are blocked.

**During the run the machine must not:**

- run agents, builds, journeys, a browser or video;
- be on battery or in a power-saving profile;
- sleep.

**How a busy night is detected.** A night is marked `valid: false`, with its reason, when any of these holds:

- the 1-minute load is above 0.5 when the run starts;
- `/proc/pressure/cpu` `some avg10` is above 5% in any sample taken during the run;
- CPU time outside the job's own scope is above 5% of one core over the run;
- the CPU is throttled (`thermal_throttle` counters rose);
- `cpu_calibration_ms` is more than 10% off the machine's reference;

An invalid night is still stored and shown. It neither confirms nor clears a regression.

**A noisy metric.** A metric whose spread over the five runs, (max − min) / median, is above 20% and above its
kind's floor (decision 8) is left out of that night, which is listed in the night's `noisy`. The floor keeps a
millisecond of jitter on a few milliseconds from counting as noise. The night's other metrics still count, so one
noisy metric does not cost a whole night. But a noisy metric is not compared, so one noisy on the gate's last three
valid nights is a gate problem: it opens one `perf-noisy` issue for that metric and machine, assigned to the owner,
holding the fixed reason `noisy` and the metric's name only, and releases are refused while it is open. The next
valid night from that machine that measures the metric closes it. Nights are counted per source, never mixed: one
source's nights neither add to another's streak nor reset it. Only the gate reports here; GitHub's runner, where
`stop_to_text_ms` is noisy most nights, opens no issue (decision 12).

### 12. The GitHub workflow

`perf.yml` runs nightly and by hand, with `concurrency: { group: perf, cancel-in-progress: false }`, the same
group as `perf-ingest.yml`, so no two comparisons overlap. As in every perf workflow, `permissions: {}` is set at the
top level and each job names its own. Each job runs one recipe (ADR 0019):

1. **`measure`** (`contents: read`, `actions: read`): `just perf-run`. When the last GitHub night is of the
   same commit, it measures nothing and stores a `skipped-unchanged` night. It uploads `night.json`, kept 90 days.
   It restores the models of `.dev/cache` that `model-test.yml` saves, and caches its own release build.
2. **`report`** (`actions: read`, `issues: write`): `just perf-report github`. It reads every
   GitHub night of the 90 days, on the same CPU model, so the nights before a step up keep it out of the
   reference (decision 8); it reads every page of runs. A night is dated by the UTC day it starts. It writes the
   summary, and adds the GitHub numbers to open `perf-regression` issues.
3. **`failure`** (`issues: write`, `if: failure()`): `just perf-failure-report`.

`perf-watch.yml` runs every morning at 08:00 UTC. That is after the night window that `scripts/perf/machines.json`
records for each machine in UTC (`window_utc`, for example `01:00-05:00`). No time zone is kept, though a window
still hints at the machine's UTC offset; the owner sets his when he adds his machine. There is one date rule: a
night is the UTC day its window starts, for the night job and the watch alike, also when the window crosses
midnight. It has one job (`actions: read`, `issues: write`), `just perf-watch-verify`. The job lists the ingest runs since the window began, and when no
valid night is among them it opens or comments on the missing-run issue. It does not depend on the machine at
all.

### 13. Cost

The GitHub job is skipped when `main` has not moved. It uses three caches:

- **Cargo:** `modules/earful/target`, keyed on `Cargo.lock`, `rust-toolchain.toml` and the profile, with prefix
  `perf-target-`, written only by this workflow;
- **models:** the same `path` and `key` expressions as `model-test.yml`, so each workflow restores the other's
  entry;
- **Nix:** as in every job.

A cold release build takes up to about 40 minutes on 4 cores, and a warm one about 5. The five runs take about 15
minutes, and `timeout-minutes` is 90. A public repo pays no runner minutes. The owner's machine spends about 20
minutes a night, and about 40 on a night with a re-run.

## Risks / Trade-offs

- **The gate depends on one machine.** A missed night neither passes nor fails. The next morning it opens or
  updates the missing-run issue, assigned to the owner, and adds a warning to the release check. The GitHub numbers keep the trend visible meanwhile.
- **A stolen machine token.** Its reach is listed in decision 10. The token is scoped to one repo and
  permission, and it expires. A forged night has to pass the same schema and commit checks as a real one.
- **History is 90 days.** The reference of an open regression lives in its issue, so expiry never loses it.
  Longer trends would need a database.
- **A slow change merges once its speed check leaves `just check`.** The gate catches it within a night or two,
  and it blocks the release until it is fixed or accepted. The nightly job records each metric before its
  assertion is removed.
- **`timing-check` is a line scan.** Every exception is a marker with a reason, reviewed in the diff, and the
  ratchet file can only shrink.
