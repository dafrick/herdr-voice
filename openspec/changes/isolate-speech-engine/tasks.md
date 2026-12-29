# Tasks

Every code task starts with a failing test. Commits with `TZ=UTC`. Timing goes to the nightly metrics, never into
push-blocking tests (`nightly-performance`).

## 0. Decisions (owner)

- [x] 0.1 The owner decides ADR 0024 and ADR 0025 and the open questions on the separate package and on
  kernels without Landlock (decided 2026-12-26); the answers go into the design, and both records become Accepted,
  with ADR 0007's and 0008's status lines `Superseded by …`, in this change's pull request (design 15)
- [x] 0.2 Once the git hooks let Proposed records through (separate pull request), move `adr-0024.md` and
  `adr-0025.md` to `docs/adrs/0024-service-with-sandboxed-engine-worker.md` and
  `docs/adrs/0025-rust-program-with-engine-workers.md`, still Proposed, with 0007's and 0008's status lines
  (design 15)
- [x] 0.3 The owner accepts ADR 0027 (decided 2026-12-27: the worker closes inherited descriptors with one
  `close_range` call through `libc`, not `nix`, so its package is `deny(unsafe_code)` with one allowed block),
  which overrides ADR 0005's `forbid(unsafe_code)` rule for the worker's package alone (design 2)

## 1. Before the code

- [x] 1.1 Audits (ADR 0020, tier 3; supply-chain pull request with the owner's approval) of `landlock` and
  `seccompiler`, or of the alternatives the audit prefers; no crate merges on a pending audit. Step 2 needs no new
  crate: `libc` is already locked and trusted by its publisher (design 2). Done: `landlock` 0.4.8 and `seccompiler`
  0.5.0, approved by the owner on 2026-12-27 with conditions L1–L3 and S1–S4 (#193,
  `modules/earful/supply-chain/reviews/sandbox.md` section 6), which task 3.2a carries
- [ ] 1.2 Spike on agentbox and the two-GPU machine, findings written into the design: for Mesa (Intel, NVK, AMD if
  one is at hand) and NVIDIA's driver, the files, folders and devices the loader and driver open during and after
  `devices()` and a first model run, and the thread count after `devices()`; whether a passed file under
  `/proc/self/fd` loads under Landlock without the models-folder rule; the cold first Stop to text with and without
  a shader cache; for each worker build (CPU and Vulkan), that nothing above descriptor 2 is open and only one
  thread runs at `main`'s entry when the service passes no descriptor, so no C or C++ static constructor keeps one
  (design 2, 4, 8). Done on agentbox, which is the two-GPU machine (Intel P630 on Mesa ANV and Quadro M2200 on
  NVK), and written into design 4a (#178): the files and devices, the thread count, the `/proc/self/fd` load, the
  cold first run; and nothing above descriptor 2 and one thread at `main`'s entry for every worker build (CPU,
  test-mode, Vulkan and v3; stopped at `main` in a debugger, `/proc/<pid>/fd` and `/proc/<pid>/task` listed, in
  design 4a). Still open, for the owner:
  - NVIDIA's proprietary driver: the M2200 runs NVK on agentbox, and switching it to NVIDIA's driver is a system
    change; AMD and an FHS distribution: none at hand. Until then the NVIDIA rows of design 4 stay marked untried
- [ ] 1.3 Ask upstream (transcribe.cpp) for a load from a buffer, a reader or a descriptor, if 0.6.0's path load is
  all there is; with one, the worker needs neither the models-folder rule nor `/proc` (design 4)

## 2. The protocol and script crates

- [x] 2.1 `crates/earful-engine-ipc`: frames, kinds, limits, the messages of design 5 and 6, and the descriptor
  rules (one per `load`, `MSG_CMSG_CLOEXEC`, `MSG_CTRUNC` refused), `forbid(unsafe_code)`. Tests first: every limit
  at and past its bound, unknown kinds, broken UTF-8, out-of-order replies, times outside the audio, too much text
  for the audio, a descriptor on another frame, two descriptors, a truncated control message
- [x] 2.2 A fuzz target for the service's reader of worker replies, with a seed corpus, next to `hello` and
  `request`
- [x] 2.3 `crates/earful-script`: the test script's types moved out of `transcribe/script.rs`, so the service's test
  mode and the test-mode worker share them (design 1, 12). Test first: today's scripts still parse

## 3. The worker

- [x] 3.1a `crates/earful-transcribe`, the channel and the job loop: the channel on stdin, `ready`, `load` with a
  passed file, `begin`, audio, `cut`, `finish`, `cancel` on a reader thread that always reads, `shutdown`, the caps
  on audio, control frames and waiting loads and the `begin` rule of design 6 (in the worker and the service's
  `Checker`), behind an engine interface;
  the test script's results as the test-mode engine (the core of 3.3); a build without the engine fails each load
  and job with a message that says so (design 1, 5, 6, 11). Tests first: replies checked by the service's
  `Checker`; a whole job and cuts answered in order with the job's times; a cancel of a running job from the reader
  thread, one between frames and one behind the next job's audio; shutdown cancels a running job; a `mode` it does
  not know refused; a service that breaks the protocol or a cap stops it, at once while the engine runs (audio for
  no job or an older one, a long prompt, many cancels, too many loads); the real binary with a test script
- [x] 3.1b The engine in the worker: the cache keyed by role, file identity, device and threads (the voice activity
  model by file alone, on one thread); the passed file checked against `load`'s identity, as a regular file, before
  and after the engine reads it; a failed load answered once more without a second read; the engine code
  moved from `transcribe/whisper.rs` and `vad.rs`, policy (energy gate, per-segment rule, GPU choice, prompt) left in
  the service (design 1, 7). Tests first: a whole job gives the same segments as today's worker thread on the speech
  fixtures; a cancel between encoder steps. The service keeps its own copy until it uses the worker (4.1) and drops
  `transcribe-cpp` (4.4); a load onto a GPU lands on the CPU until the Vulkan worker build (design 8, 9)
- [x] 3.2 Confinement in the order of design 2: a one-thread check (`/proc/self/task`, its descriptor dropped before the
  close; a folder it cannot list or more than one thread refuses to run), then inherited descriptors closed with one
  `close_range(3, u32::MAX, 0)` through `libc` in `close_inherited_descriptors`, the package's only `unsafe` block,
  under `#[expect(unsafe_code, reason = "…")]` with a `// SAFETY:` comment that closing by number is sound only as the
  first step, in one thread, before anything holds an `OwnedFd`, and only if no C or C++ static constructor keeps a
  descriptor or starts a thread before `main` (task 1.2); the package `#![deny(unsafe_code)]` with
  `clippy::undocumented_unsafe_blocks` and `clippy::multiple_unsafe_ops_per_block` denied; a non-zero return, a
  `/proc/self/fd` that cannot be listed or a number above 2 left after it refuses to run), `setsid`, death signal and
  parent check, no-new-privileges, no core dump, the one-thread check and Landlock by ABI before any driver code (the
  shader cache rule with the exact rights of design 4), GPU listing, the seccomp filter of design 2a for x86_64 and
  aarch64 (sockets, `sendmsg`, keyring, exec and process creation, `clone3` `ENOSYS`, namespaces, signals and limits and
  scheduling by pid, `TIOCSTI` on the low 32 bits, io_uring, path truncation; the write filter in CPU workers), the
  clean environment of design 3. Tests first: the sandbox self-test of design 12, at the kernel's ABI and capped at 0, 1
  and 3, with a descriptor leaked into the worker on purpose.
  - Done so far: the steps before Landlock, at the start of `main`: the one-thread check,
    `close_inherited_descriptors` and the `/proc/self/fd` check, `setsid`, the death signal and parent check
    (`--service-pid`), no-new-privileges, no core dump, and a refusal when the environment is not empty (design 3),
    each with its test; then, last, the seccomp filter of design 2a with the write filter (the CPU builds), its
    program checked call by call by a BPF interpreter in the tests, a test-mode `--self-test` (design 12) that tries
    the forbidden calls a safe API can make, and the real engine run under it in `just model-test`; then Landlock
    for the CPU build (the models folder, from `--models`), between the clean environment and the filter, reported
    in `ready` from what took effect, with the self-test at the kernel's ABI and capped at 0, 1 and 3; then the
    Vulkan build (the `vulkan` feature): its environment (design 3), its Landlock rows (design 4; built from its
    environment and the listings of `/dev`, `/dev/dri` and `/sys/devices`, the render nodes, NVIDIA's device files
    where they exist and the shader cache from `--shader-cache` required), no start without Landlock's `reads`, the
    GPU listing after Landlock and before the filter, in `ready`'s `devices`, a load onto the device `load` names
    (the CPU when that fails, `backend` saying which), and of the write filter only its metadata half (design 2a:
    Landlock has no right for a file's mode, owner, times or attributes; neither driver makes those calls under
    `strace`). Tested by the row builder's unit tests, the filter's list per build, the refusal without Landlock
    (test-mode Vulkan build at `--landlock-abi 0`), and the real-engine test built with `vulkan`, which runs the
    model on each GPU, confined
- [x] 3.2a The audit's conditions on `landlock` and `seccompiler` (#194; `supply-chain/reviews/sandbox.md` section
  6), met before the worker merges, each with its test first where it can have one:
  - L1: the worker never calls `landlock::Erratum::current()` (unsound on kernels that report an erratum 0.4.8 does
    not know, agentbox's included), enforced by `disallowed-methods` in the worker's `clippy.toml`; lifted by a
    delta audit of the `landlock` release that carries the fix (upstream #153);
  - L2: Landlock is reported from the returned `RestrictionStatus` (`ruleset` and `effective_abi`), never from
    `restrict_self()` returning `Ok`; "Landlock filesystem rules" (design 4) means `ruleset` is `FullyEnforced` or
    `PartiallyEnforced` with filesystem access handled;
  - L3: the required rules (the models folder; the render nodes in the Vulkan build) are built with `PathFd::new`
    and their errors handled; `path_beneath_rules()` only for optional rows, since it drops a path it cannot open;
  - S1: on x86_64, before any other filter, the hand-written x32 guard of design 2a (the `arch` check, then a kill
    for a call number with `__X32_SYSCALL_BIT` set). Test: the program run over a `seccomp_data` with an x32
    `socket` number kills;
  - S2: every condition on an argument the kernel reads as 32 bits uses `Dword`: the pids (`kill`, `tgkill`,
    `prlimit64`, `sched_*`, `migrate_pages`), `setpriority`'s and `ioprio_set`'s `which` and `who`, `openat`'s
    flags, `prctl`'s option, `ioctl`'s request, `clone`'s flags. Test: upper bits set on each such argument, the
    rule still holds;
  - S3: each rules `BTreeMap` built with `entry().or_default().extend(…)`, never `collect()`. Test: every call on
    the deny list appears in the compiled program;
  - S4: seccompiler's `json` feature stays off; `landlock = "=0.4.8"` and `seccompiler = "=0.5.0"` pinned, and
    any version or crates.io owner change, or an advisory, means a re-audit
  - Done: S1 to S4 for `seccompiler`, with the system call filter of 3.2; L1 to L3 and S4's `landlock` pin, with
    Landlock for the CPU build; L3's render node rule (and the shader cache's), with the Vulkan build
- [x] 3.3 The test-mode worker: the script's results behind the real channel and sandbox; crash, hang, exit,
  malformed and oversized replies, a stderr flood with escape sequences, and a slow start on cue (design 12). Done:
  the script's `worker` (`start_until`, and `faults` at `start`, `load` or `run`, each skipped once its `unless` file
  exists), each fault seen from outside through the real binary, and a test that the build without `test-mode` has
  none of it
- [x] 3.4 The report-only mode for `earful version --json`: confine, report, exit before reading stdin, without a
  driver or a model (design 13). Test first. Done: `--report` after `--models`, printing the `ready` it would send
  as one line, in both builds; the other builds' unconfined report comes with those builds (design 9)
- [x] 3.5 `suppress-check` over the library and binary targets that `cargo metadata` lists (kinds `lib` and `bin`,
  not `test`, `bench`, `example`, `custom-build` or the fuzz workspace), the worker's with their module files and
  the other packages' roots (design 2): it fails when the worker's targets hold
  more than one `unsafe_code` suppression, holds it at crate or module level or on another function than
  `close_inherited_descriptors`, or has the `unsafe` keyword (outside comments, string and character literals)
  outside that function's one block, and when another package's library or binary root is not
  `#![forbid(unsafe_code)]`. Tests first, in `suppress.test.ts`:
  - each fails: a second `unsafe` block, an `unsafe fn`, an `unsafe impl`, an `unsafe extern` block,
    `#[unsafe(no_mangle)]`, a crate-level `expect`, the suppression moved to another function, a service
    library root with `deny` instead of `forbid`, and roots found only through `cargo metadata` without `forbid`:
    a `[[bin]]` with `path = "tools/x.rs"`, a `src/bin/<name>/main.rs` and a `[lib]` with its own `path`;
  - each passes: the allowed function with its `// SAFETY:` comment and `reason = "…"` string, a doc or line
    comment and a string literal that mention unsafe, an integration test under another package's `tests/` that
    uses `unsafe` (as `crates/earful/tests/x11_clipboard.rs` does) or has no `forbid`, and a fuzz target without
    `forbid`;
  - the check passes on a copy of today's `main`, which has no worker

## 4. The service

- [x] 4.1 The worker client behind `Transcriber`: start from one long-lived supervisor thread with the service's
  pid, `setsid` in the worker, `ready` and version check, preload, jobs, results checked as untrusted, reader and
  writer threads with bounded channels and a write timeout, the worker's stderr through a bounded, sanitised pipe,
  the open model file sent and checked unchanged after the load (design 2, 5, 7), and the models folder as `--models`,
  created before the first start (also when no model is downloaded yet), since the worker refuses to run without it.
  Tests first with the test-mode worker: model loaded once across dictations; a version mismatch refused; an oversized
  reply stops the worker; the stderr flood cut and cleaned
  - The client itself is in `earful::worker` (supervisor thread, `env_clear()`, `--service-pid`, `--models` created
    first, `ready` and version check, loads with the open file and the unchanged check, whole jobs through the
    `Checker`, a cancel only while its job runs, a job checked whole before any of it is sent, `shutdown` with the
    kill after the grace, the worker killed after a misuse or a model changed during its load, reader and writer
    threads with bounded channels and a write timeout, stderr cut to 512 bytes, 20 lines a second and cleaned), tested
    in `tests/worker_client.rs` with each fault cue of 3.3.
  - The `Transcriber` over it is `worker::WorkerTranscriber`: one thread owns the worker, starts it at the first
    request (or, with Earful's policy, the first preload; the scripted worker loads nothing, so a preload does not
    start it) and again after it died, sends a model only to a worker that does not hold it, and keeps the
    policy (energy gate, voice activity file, language rule, prompt, no-speech rule) in the service; test mode uses it
    with the scripted worker and no policy (`Policy::Scripted`). The worker is found as design 9 says
    (`worker::locate`); a test-mode build takes another from `EARFUL_TEST_WORKER`, which the service tests set to
    `target/test-worker/`. Tested in `tests/worker_client.rs` (the model loaded once across dictations, silence never
    reaching the worker, a crash starting another) and `tests/sessions.rs` (a crash ends only its dictation)
  - The release `serve` runs the worker (`worker::choice::setup`, from `serve`): the builds of its install pinned
    at start, before it serves, the plan logged, `Policy::Engine`; a broken install is logged at start and each
    dictation ends with `error_internal` (4.5). Tested in `worker::choice` (the chosen build runs as the file
    hashed at start; a broken install logged and refusing every build)
  - Done in #222, #224 and #236
- [x] 4.2 Crashes, hangs, the load deadline by file size and the job deadline by audio length and model size,
  backoff and the three-crash refusal (with its charging rule: crashes and protocol violations, not deadlines); GPU
  crash to CPU with one retry, not when cancelled; after one GPU crash (not a deadline, not a reply over the text or
  segment budget, not a failure before `ready`) `backend = "cpu"` saved in the config, unless `EARFUL_VARIANT`
  forced the build, and the `gpu_fallback` note on the next outcome; cancel at once and the kill after the grace;
  `shutdown` at idle exit and stop (design 9, 10, 11). Tests first, on the fake clock, with the test-mode worker
  (its script's `worker` cues of 3.3: `hang` at `shutdown` for the stop grace while idle, `hang` at `run` during a
  job; `start_until` gives up after 120 s, so a slow start past that needs `hang` at `start`): each scenario of the
  spec's crash, deadline, backoff and cancel requirements
  - What `earful::worker` (4.1) leaves to this task: after a `cancel` it waits for the reply with no limit, where a
    cancel not answered within the grace must end in the kill; `ready`, `load` and a job's replies are waited for
    with no limit too (the deadlines above); the write timeout restarts with each `write(2)`, so a worker that reads
    slowly but steadily never trips it, and the job deadline must start before the audio is sent;
    `WorkerError::Misuse` is a service bug and is not counted as a crash
  - The worker starts with `env_clear()`; the Vulkan worker's variables of design 3 come with `Spawn::env` (4.3)
  - The GPU crash to CPU, done with 4.8: a crash after `ready` of the Vulkan worker that passed the probe (a signal,
    an exit, a violation `is_gpu_crash` counts, a broken write; not a deadline, which only clears the shader cache,
    nor a reply over the budget), while idle, at a load or in a job, moves the service to the CPU worker for its
    life; the dictation it happened in is transcribed once more there unless it was cancelled, and that retry's
    crash counts like any other; the service saves `backend = "cpu"` through `Transcriber::on_gpu_fallback`
    (the server's `config::Store::set`, so the file and `config.get` say it; a failed save is logged and the CPU
    stays), not when `EARFUL_VARIANT` chose the build (`Builds::forced`); `Transcriber::take_gpu_fallback` puts
    `gpu_fallback` on the next outcome, whatever its code
  - Part 1 (this PR's split): deadlines on `worker::clock` (the real clock, or `FakeClock` in tests, whose
    `wait_deadlines` is the event that a deadline was set), each for its stage: `ready` 30 s, a load 30 s plus
    250 ms a MiB, a job from before its audio is sent, its audio's length times 3 (`tiny`, `base`), 6 (`small`), 10
    (`medium`) or 15 (the large models, and any file not named `ggml-<id>.bin`: the catalogue carries no parameter
    count, and a quantized file keeps its family's name), at least 30 s (when the catalogue moves to GGUF files,
    whose names are not `ggml-<id>.bin`, every model gets 15 until the factor reads the new names: a note for
    that switch); the test-mode worker's `ready` and jobs
    180 s, past its gates' two minutes. Their details: "the speech engine took too long to start", "… to load the
    model", "… to transcribe". A cancel ends the request at once, and the worker has the grace to answer it (never
    past the job's own deadline) before the kill; a request cancelled meanwhile waits out no backoff and starts and
    loads nothing. A worker that exited while idle is a crash, logged with its exit status, and is replaced, and
    sent the models again, before the next request or preload. The backoff (1 s after the second crash in a row,
    doubling to 30 s; a finished job resets it, and the log says how long it waits), which a dictation does not
    wait for past its stage's deadline ("keeps stopping") and a preload never waits for. Charges per file identity
    in memory: crashes, protocol violations and writes that broke of a load to that file, of a job to its Whisper
    model; not deadlines, writes past their timeout (a hang), replies over the text or segment budget, misuse, a
    changed file or the engine's own failure; three in a row refuse the file until it changes, and a finished job
    clears its model's. `shutdown` at stop, when the transcriber is dropped, and the kill after the grace. Tested in
    `tests/worker_client.rs`, every wait under the hang ceiling, and the transcriber's unit tests
  - Left for part 2: the GPU crash to CPU (retry once, `backend = "cpu"` saved unless `EARFUL_VARIANT`, the
    `gpu_fallback` note), which needs the Vulkan worker (4.3) and the note's value (4.8); the release `serve` on the
    worker (4.1's note); both done (#229, #230, #236). Service-level tests of the spec's scenarios once the
    service's clock can be faked are a follow-up, #246: the scenarios are tested on the worker client and the
    transcriber
  - Done in #225, #229 and #230, with #236 for the release `serve`
- [x] 4.3 Choosing a worker build instead of execing the service (design 9): `variant::choose` over worker builds,
  the Vulkan worker's `ready` (with Landlock) as the probe, `backend` and `EARFUL_VARIANT` as today, the worker found
  in `libexec/`, `../libexec/earful/` or next to the service; the Vulkan worker's environment of design 3 and the
  shader cache folder of design 8 (created per version with mode 0700, other versions' removed with
  `remove_dir_all`; cleared after a GPU crash or a failure before `ready`, when the Whisper model changes, before a
  model outside the catalogue loads, and when over 64 MiB); the CPU features each build was built for, which the
  worker's report (3.4) does not carry yet (design 13). Tests first: the choice over a fake host, as today's tests;
  `hello`'s `backend` after a GPU crash; each layout; the cache folder in each of those cases
  - Part 1 (this PR's split): the Vulkan worker build itself (3.2) and what the service gives it, in
    `earful::worker::vulkan`: its environment (design 3's variables passed from the service's own, the two layer
    switches, the cache folder named to Mesa and NVIDIA), which `Spawn::env` sets after `env_clear()`, and the
    shader cache folder (`<cache home>/earful/shader-cache/<version>/`, mode 0700, other versions' removed without
    following links, cleared on request, over 64 MiB or 10,000 entries, or when it cannot be measured, a link or
    file at `earful/`, `shader-cache/` or the version's folder replaced). Tested on agentbox's
    Intel P630 (ANV) and Quadro M2200 (NVK)
  - Part 2 (this PR's split): in `earful::worker`, the choice of builds (`choice::plan`: `EARFUL_VARIANT`,
    `backend`, the Vulkan build tried first unless `backend = "cpu"`, the fastest CPU build with it) and
    `choice::builds` (the Vulkan build with its cache folder in `--shader-cache` and its environment), the builds of
    each layout from the folder the baseline was found in (`locate::installed`), the transcriber starting the Vulkan
    worker first with its `ready` as the probe (Landlock's `reads` and a GPU, else the CPU worker for the rest of
    the service's life, logged, a warning when a GPU was asked for), Whisper loaded onto that device, the cache
    cleared after a failure before `ready`, after a GPU crash or a kill at a deadline, when the Whisper model
    changes and before and after a model outside the catalogue, and at any start whose marker names no catalogue
    model; `hello`'s `backend` from the transcriber, and "whisper runs on the GPU" logged once a load lands there. Tested with the test-mode worker,
    whose script can now list GPUs in `ready` and answers `vulkan` for a load onto one
  - Part 3: the release `serve` starts the worker (`choice::setup`, 4.1's note).
    The GPU crash to CPU is done (4.2, 4.8)
  - Part 4: `ready` names the CPU features each build's ggml was built for (`cpu_features`, IPC version 2, from
    `earful-transcribe`'s `cpu` module), and `version --json` shows them for each build (design 13). The release
    has one `earful` (the baseline build's) and only worker builds in `libexec/`: the v3 and Vulkan builds make only
    their worker, and the smoke test checks each worker's features from its report, with the Vulkan worker's own
    start as the probe. `variant::start` no longer hands over or answers `EARFUL_PROBE_VULKAN` (it went in 4.4), and `gpu_support` is the install's Vulkan worker build
    (`variant::install_has_vulkan`). Tested in `earful-engine-ipc`, `earful-transcribe`'s `cpu`, `variant`,
    `tests/variant.rs` (no hand-over whatever `libexec/`, `EARFUL_VARIANT` or `backend` say), `tests/install.rs`
    and `scripts/release.test.ts`. The service never lists GPUs itself (`hello`'s `backend` is `cpu` until the
    transcriber knows its own), so it loads no Vulkan driver; the Nix Vulkan package's `earful` is a CPU build too,
    which its flake check proves with `readelf`, and `tests/install.rs` checks a running service's maps and that no
    Mesa shader cache is written. `serve` judges a worker that ends before `ready` by `version --json`'s rule
    (`report::stopped`: its own refusal line or `SIGILL` cannot run here, anything else is a broken install) and an
    `EACCES` at exec as one it cannot run, tested in `tests/worker_client.rs` (#236 review)
- [x] 4.4 `earful` drops `transcribe-cpp`; `deps-check` fails when `earful` depends on a crate that bundles ggml
  (design 1). Test first: a fixture graph with it fails
  - Part 1: the service's real-model tests and measurements run the engine in the release worker
    (`target/model-worker/`, which `just model-test` and `just perf-run` build), through `WorkerTranscriber`.
    What only the engine shows (Whisper never run on noise, the abort callback, the voice activity model's chunks,
    the models kept loaded) moved to earful-transcribe's `tests/model.rs`, and the job loop's segments on the
    three recordings are checked against what it gave when it was compared with the in-process engine (82ea1fd)
  - Part 2: `earful` drops `transcribe-cpp` and its `vulkan` feature: the service keeps Whisper's language codes,
    the thread rule and the voice activity model's file checks, and the worker runs everything else. `version --json`
    has no `cpu_features` of its own (each build's are in `worker`; design 13), which the release smoke test and
    the flake's `earful-version` check now require. `serve` no longer starts itself again without `TRANSCRIBE_*`:
    the worker gets none of the service's environment (`tests/worker_client.rs`), and the CLI still leaves them out
    of a service it starts. The thresholds' equality test went with the service's copy. `deps-check` also fails when
    `earful-transcribe` depends on `aws-lc-sys` (`scripts/check/deps.test.ts`)
- [x] 4.5 Failures to the person (design 10a): no worker failure through `dictation.start`; `error_model` for engine
  failures and `error_internal` for a broken install; `worker` in `earful version --json`, from the worker's
  `--report` (3.4; the models folder created first, since the worker refuses to run without it, and the CPU
  features from 4.3), which fails on a missing or mismatched worker; the mod's install check refuses such a release
  with a message that says to reinstall.
  Tests first, in Earful and in the mod's install tests
  - Part 1 (with 5.1's pinning): `worker` in `earful version --json` (`worker::report`): `pinned`, `chosen_cpu` (the
    CPU build `serve` would choose) and `builds`, each build by its `EARFUL_VARIANT` name with its file and its
    `--report` (version, devices, sandbox; the Vulkan build that cannot start here `unavailable`, with why), the
    models folder created first and the Vulkan build given a temporary shader cache folder, so a running service's
    is not touched. A missing, changed or unlisted build, a missing or unreadable list in a release folder, or a
    build that does not report this version and protocol fails with `broken_install` ("Earful's install is broken:
    …", "Reinstall Earful."); a listed CPU build that refuses to run here (its own refusal line, `SIGILL`, or a
    system that will not execute it) with `worker_unavailable` ("Earful's speech engine cannot run on this system:
    …"), any other failure of a listed build being a broken install; no `/proc` with `no_proc`. The service's own `version`
    and `protocol` stay beside the error (its `cpu_features` until 4.4 dropped them). The mod's install check
    refuses a broken install ("The downloaded Earful is broken, so nothing was installed. Run setup again to
    reinstall it.") and the other two
    ("Earful's speech engine can't run on this system, so nothing was installed. Reinstalling won't help: the
    details say what is missing."). The release smoke test requires the worker pinned (through the dev shell's loader it finds
    none, as expected); the journeys' tarball has the list. Tests in `tests/install.rs`, `worker::report`,
    `release.test.ts` and `setup.test.ts`
  - Part 2 (with the release `serve` on the worker): `TranscribeError::Install` for a broken install, which ends
    the dictation with `error_internal` and the detail "Earful's install is broken: …; reinstall Earful": no build
    to start (the pinning's refusal, or no worker found), a worker that cannot be started, and one of another
    version or protocol at `ready`. A listed worker that stops before `ready` (it refuses to run on this machine)
    is `TranscribeError::Unavailable`, also `error_internal`, with "Earful's speech engine cannot run on this
    system: …" and no advice to reinstall. Engine failures stay `error_model`. Tested in `tests/sessions.rs` (a
    worker that cannot start), `tests/worker_client.rs` (both kinds), `tests/install.rs` (the release `serve`, also
    with an old service build in `libexec/`, pins at start and logs a broken install before it listens) and the
    transcriber's unit tests
  - Part 3: each build's `cpu_features` in `version --json`, from its report (4.3's part 4)
  - Done in #234, #236 and #237. Show on "Couldn't transcribe" opens a popup without the outcome's detail: #243
- [x] 4.6 The service sets itself not dumpable (design 2b); `scripts/dev.ts` reaps through the pid file instead of
  the service's `/proc`. Tests first: the worker's self-test cannot open the service's `/proc/<pid>/mem`
  - Done in #242, differently: release builds set themselves not dumpable at the start of `serve`; debug and
    test-mode builds stay dumpable, so the tests' watchdogs, their leftover checks and `scripts/dev.ts` keep finding
    a service by its environment, and `dev.ts` did not move to the pid file. The proof is the release smoke test (the
    release service's `/proc/<pid>/environ` and `mem` refused to another process of its user, its parent) and
    `tests/install.rs`'s release-profile test (`environ`, `maps` and `mem` refused), which `just model-test` runs
- [x] 4.7 The rule that only a worker with Landlock may load a model outside the catalogue's formats, and that the
  Vulkan worker runs only with Landlock (design 4): "with Landlock" is `reads` in `ready`. Every model the service
  passes must resolve beneath the models folder (a file there that links elsewhere fails the load under Landlock,
  which checks the reopen through `/proc/self/fd/<n>` against the real file), and the folder must exist before the
  first start. Tests first
  - Done in 4.3's part 2, on the service side: a model the person supplied (`CheckedFile::is_catalogue`, which no
    release build makes yet) is refused with a load error in a worker without `reads`; a worker without `reads`
    logs once per service that catalogue models still run; a model that does not resolve beneath the models folder
    is refused before any worker starts. The Vulkan worker without `reads` gives way to the CPU worker (4.3)
  - Any GGUF model needs `reads` too (design 4), catalogue or not. Today `CheckedFile::open` refuses every GGUF
    file on every system, which is stricter. The change that lets Earful load GGUF files must turn that refusal
    into "only in a worker with `reads`" (the GGUF magic, not the catalogue, decides), with its test
- [x] 4.8 The `gpu_fallback` note (design 9): the `NoteCode` value in `earful-proto`, the schema and its minor
  protocol version (`compat-check`), and the mod's control and popup message with the way back to "Run on"; the
  mod's Save sends `backend` only when the person changed it, and its settings refresh on the note. Tests first, in
  Earful and the mod (a popup opened before the crash, then saved, keeps `cpu`); the crash journey of 6.2 covers it
  on the GPU path where the script can say so
  - Done: `NoteCode::GpuFallback` in protocol 1.5.0 (`compat-check`: a minor). The mod's control says "GPU crashed ·
    now on CPU" with Settings on a delivered or no-speech outcome that carries it; the popup says under the last
    result "The GPU engine crashed, so Earful now runs on the CPU. You can switch back under Run on.", reads the
    settings again when an outcome with the note arrives (keeping a "Run on" the person picked and has not saved),
    and its Save sends `backend` only when "Run on" differs from the settings Earful returned. Test mode's script
    has a `gpu_worker` (the test worker plays it with `--test-gpu`), which a test-mode `serve` tries first as a
    release would, so the settings journey's "The GPU engine crashes" paths run it, with the popup closed and
    open

## 5. Builds and release

- [x] 5.1 `scripts/release.ts`: one service build per architecture, `libexec/earful-transcribe`, `-v3` and
  `-vulkan`; the instruction scan on the worker builds; the ELF checks (glibc, `NEEDED`) on every ELF in the folder;
  the smoke test runs each worker's sandbox self-test; `binary_bytes` covers the folder.
  Tests first in `release.test.ts`
  - Part 1: each build job makes its variant's worker with its service, in one cargo run (so one engine build and
    one instruction scan cover both); the tarball adds `libexec/earful-transcribe`, `-v3` (x86_64) and `-vulkan`,
    and `libexec/earful-transcribe.sha256`, their hashes, written at pack time; the worker builds' ELF check allows
    no libasound; the smoke test checks the list against the files and runs each worker's `--report` (its confined
    `ready`, of the release's version; the release build has no self-test). The Vulkan worker's report must list a
    Vulkan device where the probe finds one; without one (CI's runners) it must refuse as the Vulkan build does
    (exit 1, "it finds no GPU render node"), which a CPU build under its name does not (exit 2 on `--shader-cache`).
    The release workflow is unchanged.
    The service's own variants (`libexec/earful-v3`, `-vulkan`) are gone since release `serve` uses the worker
    (Part 4), and `binary_bytes` sums the folder's builds (the baseline `earful` and the three worker builds; from
    4.4's Part 1, before which it measured only the service)
  - When release switches to the worker: `worker::locate` trusts the folder of the `earful` it runs from, so a
    release run from a shared writable folder (such as `/tmp`) would run another user's `libexec/earful-transcribe`.
    The owner chose pinned hashes (design 5, "Pinned builds"), not rules on owners and modes: the tarball has
    `libexec/earful-transcribe.sha256`, written at pack time, and the service refuses a worker build, `-v3` and
    `-vulkan` included, that is not listed there with its hash: it reads the list and hashes every build at start,
    before it serves, and runs each as the file it hashed (tests first, one per case: a missing list, a missing
    listed build, a changed one, one not listed, a link to a listed file, one replaced after it was hashed, the
    development layout unpinned), and `earful version --json` reports it (4.5)
  - Pinning done in `worker::pin` (tests for each case above, the replaced file in `tests/worker_client.rs`):
    `choice::builds` starts the opened files. Left for 4.3's part 3: release `serve` pins at start, before it
    serves, and a broken install ends a dictation with `error_internal`
  - Done in #231, #234, #237 and #238 (`binary_bytes`); the v3 build's check at `main` is 1.2's
- [x] 5.2 `nix/earful.nix` builds both packages, with `$out/bin/earful` and `$out/libexec/earful/` (design 9);
  `.cargo/config.toml` for the worker's variants; the mod's unpacking keeps `libexec/` (its regular-files rule
  already does; a test with the new layout)
  - Done in #232 (the package, its workers and hash list, the flake checks) and #231's `setup.test.ts` (the tarball
    with `libexec/` unpacks as it is); `.cargo/config.toml` needed nothing, as the release passes each variant's own
    settings. Since #242 the Vulkan package's second run builds only the CPU worker
- [x] 5.3 The `just` recipes that run Earful's tests build `earful-transcribe` first (with `test-mode` where needed),
  and the tests find it through `Options` (design 12)
  - `just earful-test` builds the test-mode worker into `target/test-worker/` first (`earful-test-worker-build`);
    `tests/worker_client.rs` finds it there, and the service tests pass it to the test-mode service through
    `EARFUL_TEST_WORKER`. `earful-test-mode-build` (`journey-run`, `journey-check`) puts it next to the journeys'
    `earful`, and the journeys' release tarball has it in `libexec/`. `model-test` and `perf-run` build it when their
    tests go through the worker (6.1, 6.3)

## 6. Tests across the boundary

- [ ] 6.1 Model tests (`just model-test`) through the worker, on x86_64 and aarch64; the by-hand run on the two-GPU
  machine before the release, as for the switch
- [x] 6.2 The crash journey (design 12), its storyboard compared with the board if there is one (#241; the Show
  popup's missing detail after it is #243)
- [x] 6.3 Perf: the metrics of design 14 in `metrics.json` with their budgets; `rss_peak_mib` over both processes;
  a by-hand `just perf-run` on agentbox before and after, recorded in the pull request (#238, #244)
- [ ] 6.4 A nightly run of the model and GPU tests with the filter in `SECCOMP_RET_LOG` mode, listing the calls the
  engine makes, compared with the deny list on each engine bump (design 2a)

## 7. Docs

- [x] 7.1 `docs/architecture.md` §1 and §5 (the worker, the process model), Earful's README (what the sandbox does,
  `earful version --json`, installing from source with the worker) and CONTRIBUTING (building and finding the
  worker), `modules/earful/CHANGELOG.md` under `## Unreleased`

## 8. Follow-ups

- [x] 8.1 Notes in `add-dictation-pause`, `add-stop-on-silence` and `add-chunked-transcription` designs: the live
  voice activity model and chunks go through the worker (`mode: vad`, `cut`; design 6)
- [ ] 8.2 Issue #99's ship date met: the worker is in an Earful release by 2027-06-19; the speech review file's
  re-review entry updated by its owner (supply-chain pull request)

- [ ] 8.3 The Vulkan worker's read rule on NixOS narrowed from all of `/nix/store` to the driver's closure: the store
  paths that `/run/opengl-driver`, the ICD and layer manifests and the worker's own libraries resolve to, with their
  `RUNPATH` dependencies (design 4); the spike's GPU runs repeated with the narrow rule

## 9. Archive

- [ ] 9.1 Archive the change, in a pull request of its own, after `add-voice-dictation`, `add-backend-setting` and
  `switch-to-transcribe-cpp`, whose specs its `MODIFIED` deltas change (design 16)
