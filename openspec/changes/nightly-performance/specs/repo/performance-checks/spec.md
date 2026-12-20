## ADDED Requirements

### Requirement: No push-blocking check depends on elapsed time
No test or journey in `just check` or the model tests SHALL pass or fail on how long something took. Tests SHALL
wait for events, gates or a fake clock. A time limit SHALL appear only as a hang ceiling of at least a minute,
which a passing run never reaches, or as a lower bound timed from before its cause. A blocking check SHALL report
any other wall-clock reading or sleep in test code, naming the file, line and rule, unless the line carries an
inline marker with a reason.

#### Scenario: A test asserts a duration
- **GIVEN** a test that asserts something finished in under a second
- **WHEN** `just check` runs
- **THEN** it fails, naming the file, the line and `timing.wall-clock`

#### Scenario: A test sleeps to let something happen
- **GIVEN** a test or journey that sleeps a fixed time before it checks a state
- **WHEN** `just check` runs
- **THEN** it fails, naming the file, the line and `timing.sleep`

#### Scenario: A hang ceiling or a marked exception
- **GIVEN** a wait bounded by the shared hang ceiling, or a line marked as an exception with its reason
- **WHEN** `just check` runs
- **THEN** that line passes; a marker without a reason fails

#### Scenario: A busy machine
- **GIVEN** a machine whose 1-minute load is several times its core count
- **WHEN** `just check` runs on a correct tree
- **THEN** no test fails because it ran slowly; the run only takes longer

### Requirement: Performance is measured every night
A scheduled workflow SHALL measure, on one fixed runner type, the latencies the specs promise (state publish,
start to recording, Stop to transcribing and to text, cancel, level rate, service start, exit) and the trends no
spec bounds (model load, real-time factor for the tiny and base models on the test fixtures, peak memory, binary
size). Each metric SHALL be the median of five runs.

#### Scenario: A night on a new commit
- **WHEN** the nightly workflow runs and `main` moved since the last saved night
- **THEN** it saves one JSON result with the median and spread of every metric, and writes a table of tonight,
  the baseline, the change and the budget to the job summary

### Requirement: Nightly results are kept and never block
Each night's results SHALL be kept as JSON, with the commit, the CPU model and the runner image, in a history that
lasts. The workflow SHALL skip a night when `main` has not moved since the last saved one, and SHALL NOT be
required for a push or a merge.

#### Scenario: Main has not moved
- **WHEN** the nightly workflow runs and the last saved night is of the same commit
- **THEN** it measures nothing and says so in the summary

#### Scenario: The workflow fails
- **WHEN** the nightly workflow fails or reports a regression
- **THEN** no push, pull request or merge is blocked by it

### Requirement: Regressions are found against a rolling baseline and reported once
Each metric SHALL be compared with the median of the last 14 saved nights on the same CPU model, and only when
there are at least 5. A metric SHALL count as regressed when it is worse than that baseline by more than its
tolerance and by more than a fixed floor, or when it breaks its spec budget, on two nights in a row. A regression
SHALL open one issue labelled `performance` with the numbers, or comment on the open one; a night back within
tolerance SHALL comment that it is back to normal.

#### Scenario: One noisy night
- **GIVEN** a metric over its tolerance tonight but not last night
- **WHEN** the night is compared
- **THEN** no issue is opened or commented on

#### Scenario: A real regression
- **GIVEN** a metric over its tolerance two nights in a row and no open `performance` issue
- **WHEN** the second night is compared
- **THEN** one issue opens with the metric, tonight's median, the baseline, the change, and the commits since the
  last good night; a third such night comments on the same issue

#### Scenario: A short or mixed history
- **GIVEN** fewer than 5 saved nights on tonight's CPU model
- **WHEN** the night is compared
- **THEN** only the spec budgets are checked, and the summary says the baseline is not yet ready
