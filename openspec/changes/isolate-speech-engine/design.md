# Design

## Context

Today the engine runs on one `earful-whisper` thread inside `earful serve` (`transcribe/whisper.rs`). That thread
owns the loaded Whisper model, its session and the voice activity model, and keeps them warm across dictations. A
panic there is caught and the model is dropped, but an `abort()` from `GGML_ASSERT` (the audit's L9), a segfault in
a GPU driver, or a memory bug a model file reaches takes the whole service with it: every connected client loses
its session, and the code that went wrong runs with everything the service can reach. That is the token in
`connection.json`, the keyring that unlocks history, the herdr terminals the sinks type into, and the network.

What exists that this change builds on:

- **Model checks.** `CheckedFile::open` opens a model once, checks its identity against the SHA-256 check and its
  magic against `MODEL_MAGICS`, and the engine reads that open file through `/proc/self/fd/<n>`
  (`switch-to-transcribe-cpp` design 5).
- **A child process already.** The Vulkan probe (`variant::probe`) runs a build in a child, so a broken driver
  crashes only the child, and `serve` execs into the build it chose (`libexec/earful-v3`, `earful-vulkan`).
- **Engine variables.** `TRANSCRIBE_*` variables are kept from the service (`switch-to-transcribe-cpp` design 4).
- **The `Transcriber` trait** (`preload`, `transcribe`), which the session engine, test mode, the model tests and
  the perf metrics use; the test-mode `ScriptedTranscriber` stands in for the engine.
- **Perf tooling** (`nightly-performance`): `just perf-run`, `metrics.json`, the nightly history, with model load,
  real-time factor, Stop to text, peak memory and service start already measured through `Deps::system`.

An independent second opinion on this plan recommended that the worker's interface be able to carry chunked or
streaming transcription later (push audio, cut a segment, finish) without a rewrite. Decision 6 does that.

## Goals / Non-Goals

**Goals:** the engine out of the service's address space; the worker confined as far as the kernel allows, with
a clear rule for what happens when it allows less; a crash costs one dictation at most; no change clients can see
when nothing crashes; no measurable slowdown; an interface that chunking and streaming fit.

**Non-goals:** chunking, streaming, GGUF or person-supplied models (each a change of its own, now possible);
confinement on macOS or Windows; the cleanup model's runtime; protocol changes.

## Decisions

### 1. A separate executable in its own package, not a subcommand

The worker is `earful-transcribe`, built from a new crate `crates/earful-transcribe`. The protocol between them is
a third crate, `crates/earful-engine-ipc`, plain Rust with no native code, which both use. `earful` drops its
`transcribe-cpp` dependency.

Why not `earful transcribe-worker`, the same binary started again:

- **The service would still link the engine.** A Cargo package's `-sys` link directives apply to every binary in
  it (ADR 0022), and a subcommand is the same binary anyway. With its own package, the process that holds the
  token, the keyring and the sinks has no ggml, no transcribe.cpp and no Vulkan loader in it at all, and the rule
  of ADR 0022 on ggml copies becomes a rule per package that `deps-check` can check (`cargo tree -p earful -i
  transcribe-cpp-sys` finds nothing).
- **Only the worker needs CPU and GPU builds** (decision 9). The service is built once per architecture instead of
  three times; the tarball holds one service and three small engine builds instead of three full services.
- **Falling back from the GPU to the CPU no longer needs a service restart.** The service starts another worker
  build.
- **No hidden command.** A subcommand would show up in the CLI that `cli-check` (clerical) checks, or need an
  exception there.

The cost: one more crate and binary in the build, the release and the Nix package; tests that start the real
worker need it built (it is a workspace member, so `cargo build` and `cargo test` in the workspace build it); and
the worker has to be found (decision 9). A later cleanup worker (`add-transcript-cleanup`) would follow the same
pattern with its own package.

**Where the line is.** The worker is mechanism, the service is policy:

- in the worker: loading the Whisper and voice activity models, finding the speech span, running Whisper,
  returning its segments with their times; listing the GPU devices;
- in the service: the SHA-256 and format checks (`CheckedFile`), the energy gate, choosing the GPU (`gpu_index`,
  ADR 0023), the language and the initial prompt, the per-segment no-speech rule (`silence::decide`), the
  replacement rules and everything after.

So the policy code stays tested where it is, the worker stays small, and the energy gate drops silent recordings
before any audio crosses the boundary.

### 2. Confinement on Linux, in this order

The worker confines itself as it starts, before it reads any model or any audio. Steps, in order:

1. **Started clean.** The service starts it with `env_clear()` and an allowlist (decision 3), stdin as its end of
   the socket pair (decision 5), stdout to `/dev/null`, stderr to the service's stderr, no other open file
   descriptor (`O_CLOEXEC` everywhere, which Rust's standard library already does), the working folder `/`.
2. **Ties to the service.** `PR_SET_PDEATHSIG` with `SIGKILL`, then a check that the parent is still the one that
   started it (the race the man page describes), so the worker never outlives the service.
3. **No new privileges.** `PR_SET_NO_NEW_PRIVS`. Required: seccomp needs it, and it stops a setuid program from
   gaining anything should the worker manage to start one.
4. **No core dumps, no tracing.** `RLIMIT_CORE` to 0 and `PR_SET_DUMPABLE` to 0. A crash dump of the worker would
   hold the person's audio and text (ADR 0013); not dumpable also keeps other processes of the same user from
   attaching to it or reading its memory through `/proc`.
5. **GPU set-up, Vulkan build only.** It lists the Vulkan devices (`transcribe_cpp::devices()`), which loads the
   Vulkan loader and the driver and opens the render nodes. This runs driver code, but on no input from outside:
   no model and no audio has arrived yet. Implicit Vulkan layers are turned off (decision 3).
6. **Landlock**, best effort by kernel (decision 4): the filesystem rules, then the network and scope rules where
   the kernel has them.
7. **seccomp**, required: a filter for the whole process (`SECCOMP_FILTER_FLAG_TSYNC`; there is only one thread at
   this point), which returns `EPERM` (not a kill, so a library that only probes fails cleanly) for:
   - every socket call: `socket`, `socketpair`, `connect`, `bind`, `listen`, `accept`, `accept4`, and `sendto` or
     `sendmsg` with an address. The worker never needs a new socket: its one socket is inherited. This is what
     makes "no network" hold on every kernel, and it also covers D-Bus, the keyring daemon's socket and any
     abstract Unix socket;
   - the kernel keyring: `add_key`, `request_key`, `keyctl`;
   - starting programs: `execve`, `execveat`;
   - other processes: `ptrace`, `process_vm_readv`, `process_vm_writev`, `pidfd_getfd`, `kill` and `tgkill` outside
     its own process;
   - escaping the sandbox: `io_uring_setup`, `io_uring_enter`, `io_uring_register` (io_uring would open sockets
     and files past this filter), `unshare`, `setns`, `mount` and the new mount API, `pivot_root`, `chroot`,
     `bpf`, `perf_event_open`, `userfaultfd`, `kexec_*`, `init_module`, `finit_module`, `delete_module`,
     `personality`, `seccomp` itself;
   - a call made with another architecture's numbers (32-bit calls on x86_64) kills the process.

   A deny list, not an allowlist: ggml, its thread pool and the GPU drivers make many calls (`ioctl` on the render
   node, `mmap`, `futex`, `clone` for threads) that change with each driver and library version. An allowlist would
   break dictation on a driver update; the deny list blocks what an attacker needs to leave the process or reach
   the person's data. The list is in one place, tested (decision 12) and re-read on every engine bump.
8. **Report and serve.** The worker sends `ready` with what it achieved (decision 4) and starts reading jobs.

Tools: the `landlock` crate (from the Landlock maintainers) and `seccompiler` (from the rust-vmm and Firecracker
projects, pure Rust, x86_64 and aarch64). Both are critical dependencies (ADR 0005), audited at tier 3 by ADR 0020
before they merge, in the worker's package only. Steps 2 to 4 use `rustix`, which Earful already depends on. No
step needs `unsafe` code of Earful's own: the worker's crate is `#![forbid(unsafe_code)]` like the service's,
since the engine's bindings live in `transcribe-cpp`.

Rejected:

- **bubblewrap, firejail, systemd-run or minijail** around the worker: not installed everywhere, often blocked by
  user namespace limits (Ubuntu 24.04 restricts unprivileged user namespaces), and one more program to trust.
- **A network namespace** (`unshare(CLONE_NEWNET)`): needs an unprivileged user namespace, which many systems turn
  off; seccomp gives the same result for a process that needs no sockets.
- **A seccomp allowlist**: see step 7.
- **A memory limit** (`RLIMIT_AS`): GPU drivers map large address ranges, and the large models need gigabytes; an
  out-of-memory kill of the worker already costs only its dictation.

### 3. The worker's environment

The worker starts with an empty environment plus only what the Vulkan loader needs to find the driver:
`XDG_DATA_DIRS`, `XDG_CONFIG_DIRS`, `VK_DRIVER_FILES`, `VK_ICD_FILENAMES`, `VK_ADD_DRIVER_FILES`, and
`GGML_VK_VISIBLE_DEVICES`, which ADR 0023 keeps as the person's way to narrow the list. The service adds
`VK_LOADER_LAYERS_DISABLE=~implicit~`, so overlay layers that other programs install (screen recorders, game
overlays) are not loaded into the worker, and the GPU shader cache settings of decision 8.

So no `TRANSCRIBE_*` variable can reach the engine however the service was started, and no `LD_PRELOAD`,
`HOME`, `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`. The re-exec of `serve` without `TRANSCRIBE_*`
(`switch-to-transcribe-cpp` design 4) becomes unnecessary once the service no longer links the engine; it stays
until that change is archived, and a later clean-up removes it with its spec. The CPU builds get no variables at
all.

The thread count comes from the service in the `load` message (today's rule, half the CPUs the service may use), so
the worker reads nothing from `/sys` or `/proc` for it.

### 4. Landlock rules and the policy when the kernel has less

**Filesystem rules** (Landlock ABI 1, Linux 5.13, and later):

| What | Access |
|---|---|
| The models folder (`$XDG_DATA_HOME/earful/models/`) | read files |
| Vulkan build: `/dev/dri/renderD*` (never `/dev/dri/card*`), and `/dev/nvidia*`, `/dev/nvidiactl`, `/dev/nvidia-uvm` where they exist | read and write files, and `ioctl` on devices (ABI 5) |
| Vulkan build: the shader cache folder, only if decision 8 keeps one | read and write files, make files |
| everything else | nothing |

The models folder is readable because the engine loads a path, and the path it gets is `/proc/self/fd/<n>` of the
file the service sent (decision 7); Landlock checks such an open against the file's real place. Task 1.2 checks on
a real kernel whether the passed file alone is enough. If it is, the rule goes, and the worker can read no file it
was not handed. The shared libraries and the Vulkan driver are loaded before step 6, so they need no rule; a driver
that loads more files later shows up in the spike (task 1.2) and gets a read-only rule for exactly that folder.

**Network and scope rules** where the kernel has them: TCP bind and connect denied (ABI 4, Linux 6.7), abstract
Unix sockets and signals to processes outside the sandbox denied (ABI 6, Linux 6.12). seccomp already blocks every
socket, so these are a second wall, not the first.

**When the kernel has less.** The worker always applies the highest Landlock ABI the kernel offers, and reports in
`ready` what it got: the Landlock ABI (or none), and that seccomp and no-new-privileges are on. The policy:

- **Required everywhere:** a separate process, no-new-privileges, the clean environment, no core dump, and seccomp.
  Every kernel Earful supports (glibc 2.35 and later) has seccomp filters. If the worker cannot install them it
  refuses to run, and a dictation ends with `error_model` and a message that names the missing feature. There is
  no in-process fallback: the service does not link the engine.
- **Best effort for catalogue models:** with no Landlock (a kernel older than 5.13, or one built without it in its
  security modules), the worker still runs, with seccomp only: no network, no keyring, no programs, but the files
  of the person's user are readable. `serve` logs a warning once per start, and the sandbox state is in `earful
  version --json` (decision 13). The catalogue's `.bin` models are hash-checked and their loaders were found
  hardened by the audit, so refusing dictation there would cost more than it protects.
- **Required for anything else:** a model from outside the catalogue, any GGUF model, and any model the person
  supplies MUST NOT be loaded unless the worker reports Landlock filesystem rules (ABI 1 or later) on top of
  seccomp. This change adds that check, though nothing in the catalogue needs it yet, so the change that brings
  the first such model finds the rule in place.

A test-only switch makes the worker apply at most a given ABI, so the tests cover the old-kernel paths on a new
kernel (decision 12).

Open for the owner: whether to refuse catalogue models too without Landlock (fail closed everywhere). This design
says no, for the reasons above.

### 5. The channel: a socket pair, framed messages

The service makes a Unix stream socket pair and gives one end to the worker as its stdin (`Stdio::from` an
`OwnedFd`, no `pre_exec` and so no `unsafe`). A stream rather than a packet socket, so the same framing works on
macOS later; file descriptors travel with `SCM_RIGHTS` on the same socket (`rustix`).

Each message is a frame:

| Bytes | Meaning |
|---|---|
| 4 | length of the rest, little-endian `u32` |
| 1 | kind |
| n | body |

- **Control messages** (every kind but audio): a JSON object, read with `deny_unknown_fields`, at most 64 KiB.
- **Audio**: a job id (`u64`), a sequence number (`u32`) and 16-bit little-endian samples at 16 kHz, at most 1 MiB
  per frame (about 32 s). The service already keeps the recording as 16-bit samples; the worker turns them into
  floats, as `to_f32` does today. Half the bytes of sending floats.
- **Results** from the worker: JSON, at most 1 MiB.

**Trust runs one way.** The service trusts nothing the worker says: the worker is the process a hostile model may
control. The service's reader checks every frame's length before reading it, refuses an unknown kind, an oversized
body, invalid UTF-8, a reply for a job it did not send or out of order, a segment whose times fall outside the
audio it sent, more text than the audio can hold (a bound per second of audio, in the code with the limits) and
more segments than that. Any violation is treated as a crash: the worker is killed and the job fails (decision 10).
This reader is a fuzz target next to `hello` and `request` (ADR 0005: inputs from outside have limits and are
validated; the parser is fuzzed).

The worker checks the service's frames too, but only to fail cleanly: a malformed frame from the service is a bug,
and the worker exits.

**Versions.** The first message is the worker's `ready`, with its version and the IPC version. The service accepts
only its own Earful version: worker and service always come from the same release folder (decision 9), and a
mismatch means a broken install, which ends the dictation with `error_model` and a message to reinstall.

The message list (names illustrative; the code decides the spelling):

| From | Message | Meaning |
|---|---|---|
| worker | `ready {version, ipc, devices, sandbox}` | started and confined; the GPU devices (Vulkan build); what confinement it achieved |
| service | `load {role, file id, device, threads}` + fd | load the Whisper or voice activity model from this open file onto this device; unchanged identity means it is already loaded |
| worker | `loaded {role, file id, backend}` / `load_failed {role, message}` | |
| service | `begin {job, mode, language, prompt, vad}` | a new job; `mode` is `whole` here (decision 6) |
| service | audio frames `{job, seq, samples}` | |
| service | `cut {job, seq}` | the audio up to `seq` is one closed segment (decision 6) |
| service | `finish {job}` | no more audio |
| worker | `segment {job, seq, span, segments}` / `no_speech {job, seq}` | one closed segment's result: the speech span the voice activity model found and Whisper's segments with times |
| worker | `done {job}` / `failed {job, message}` / `cancelled {job}` | |
| service | `cancel {job}` | stop this job at the engine's next step |
| service | `shutdown` | release the models and exit |
| worker | `stats {loads, vad_loads, inferences, aborts}` | test and perf builds only: the counters tests read today |

### 6. Jobs that can grow into chunks and streams

The second opinion asked that the interface carry chunked or streaming transcription later without a rewrite. So
the unit is a **job** that is fed incrementally, not a call that takes a whole recording:

- **Today (`mode: whole`).** The service sends `begin`, the recording's audio frames and `finish` when the person
  stops. The worker treats `finish` as the one `cut`: it finds the speech span, runs Whisper once and replies
  `segment` then `done`. Exactly today's behaviour, one segment per recording (ADR 0015).
- **Chunked transcription (`add-chunked-transcription`).** The service's `segment` stage sends audio frames while
  recording and a `cut` at each pause it chose. The worker transcribes each closed segment at once and replies
  `segment` for it, in order; the service joins the texts. The carry-over prompt (that change's design 2) is a
  field of `cut`, since the service holds the joined text. Memory stays bounded: the worker drops a segment's
  audio once it has replied, and the socket's own buffer and a cap of closed segments waiting push back on the
  service.
- **A streaming model** (Nemotron, the non-goal of `switch-to-transcribe-cpp`): `mode: stream` maps onto
  transcribe.cpp's `Session::stream` (begin, feed, finalize), with `segment` replies as the engine commits text.
- **A live voice activity stream** for pauses and stopping on silence (`add-dictation-pause`,
  `add-stop-on-silence`): a job with `mode: vad`, whose replies are the speech probabilities per frame. Those
  changes planned to run Silero in the service; after this change every use of the engine goes through the worker,
  which their designs must say (tasks 8.1).

What this change builds is only `whole`. The others are listed so the message shapes do not need to change: a job
id on every message, sequence numbers on audio, `cut` separate from `finish`, results per segment. The worker
refuses any mode it does not know with `failed`. Jobs run one at a time, in the order they began, which is what a
queue of dictations (`add-send-immediately`) needs.

### 7. Models handed over as open files

The service opens and checks the model as today (`CheckedFile::open`: identity, SHA-256 check by identity, magic)
and sends that open file to the worker in `load`, with its identity. The worker passes `/proc/self/fd/<n>` to the
engine, as the service does today, so the engine parses the very file that was checked; the worker never opens a
model by name and never sees the models folder's names. The worker keeps the model loaded and the file closed
after the load.

**The cache.** The worker keeps one loaded Whisper model and one voice activity model, keyed by the identity the
service sent, across dictations, as today's worker thread does. A `load` with the identity that is loaded costs
nothing; another identity drops the old model first, so two never share memory. The service sends `load` at the
start of a dictation (`preload`), so a cold load still overlaps with speech (ADR 0007), and again before `begin`,
which the worker answers at once when nothing changed. After the load the service checks again that its open file
is unchanged (`OpenModel::unchanged`), as today, and drops the job if it changed.

### 8. The GPU in the worker

The Vulkan build lists the devices before confinement (decision 2, step 5) and sends them in `ready`. The service
chooses the device with today's rule (`gpu_index`, ADR 0023) and names it in `load`. If the load on the GPU fails,
the worker loads on the CPU, as today, and says so in `loaded`. `backend = "cpu"` in the config means the service
starts a CPU build of the worker at all (decision 9).

**Shader cache.** Mesa writes compiled GPU programs to `~/.cache/mesa_shader_cache`. The worker has no access
there. Two choices, decided by task 1.2's measurement:

- no cache (`MESA_SHADER_CACHE_DISABLE=true`), if the worker's Vulkan start is at most about 300 ms slower without
  it; nothing the worker writes outlives it;
- otherwise a folder of Earful's own, `$XDG_CACHE_HOME/earful/gpu-cache/` (`MESA_SHADER_CACHE_DIR`), the only
  place the worker may write. A compromised worker could leave files there that a later worker's driver reads, so
  this is the second choice.

NVIDIA's proprietary driver needs `/dev/nvidia*` and may read more; the spike records what it needs, and if it
cannot run confined the Vulkan build falls back to the CPU on such a machine, with a warning, rather than run
unconfined.

### 9. Builds and choosing one: no more re-exec of the service

A release folder holds `earful` (the service and CLI, one build per architecture) and in `libexec/`:
`earful-transcribe` (baseline CPU), `earful-transcribe-v3` (x86_64 only) and `earful-transcribe-vulkan`. The
service finds them in `libexec/` next to its own executable (`/proc/self/exe`), never through `PATH` or a variable;
a development build finds `earful-transcribe` next to itself in Cargo's target folder. Test builds may name another
binary through `Options`; release builds cannot.

The choice is today's rule in `variant::choose`, now about the worker: `EARFUL_VARIANT`, then `backend` in the
config, then Vulkan if its worker starts and lists a GPU, then v3 if the CPU has its features, else the baseline.
The Vulkan probe is the Vulkan worker's own start: its `ready` with a device is the probe passing, and that worker
stays as the worker. No separate probe process, and `serve` no longer execs another build of itself.

**When the worker starts.** `serve` starts the worker before it listens, so `hello`'s `backend` is known as
today, and waits for its `ready` up to today's probe limit when the GPU may be used. A CPU-only start does not
wait: the CPU worker's `ready` comes within milliseconds, and the service listens meanwhile. The worker has no
model until the first dictation's `preload`, as today. Idle exit (ADR 0007) sends `shutdown`, then kills the worker
after a short wait.

**GPU fallback.** If the Vulkan worker crashes while loading or running, the service starts the CPU worker for the
rest of its life and logs it; the dictation that crashed fails (decision 10), and `hello`'s `backend` reports `cpu`
to later connections. Before, a driver crash during the probe only changed the build; now any driver crash does.

The release check of the CPU level (the instruction scan) moves to the worker builds; the service has no ggml, so
there is nothing to scan in it. `earful version --json` keeps `cpu_features`, reported for the worker build the
service would choose.

### 10. Crashes, hangs and restarts

The service watches the worker through its socket (end of file) and its exit status.

- **A crash while a job runs** (a signal, an exit, a reply that breaks decision 5's rules): that job ends with
  `error_model` and a message ("the speech engine stopped"), and the session ends as any `error_model` does. No
  retry on the same build: a crash a model causes would happen again and double the wait. The one exception is a
  crash on the GPU, which falls back to the CPU (decision 9) and retries that dictation there once, since the
  recording is still in the service's memory.
- **A crash with no job** (while loading, or idle): logged; the next dictation's `preload` starts a new worker.
- **Restarts back off.** Every start is lazy (on the next `preload` or `begin`). After two crashes in a row, the
  next start waits 1 s, then 2 s, 4 s, up to 30 s; a job that finishes resets it. A dictation never waits for the
  backoff beyond its own transcription: it fails with `error_model` saying the engine keeps stopping.
- **A model that keeps crashing the engine** (three crashes in a row while that file identity was loading or
  running) is refused before it reaches a worker, with `error_model` asking to reinstall it, until its identity
  changes. A damaged or hostile file then cannot crash-loop the worker.
- **A hang.** A cancel or a `shutdown` that the worker does not answer within a grace period (5 s by default,
  longer than one encoder pass of the large models on a slow CPU) ends in `SIGKILL`. The next dictation pays one
  model load. The values here are defaults in the code, tuned with the nightly numbers.

Clients see no new outcome: an engine crash was a service crash before (the connection closed, `error_internal`
in the client); now it is the dictation's own `error_model`, with the other sessions and connections untouched.
Outcome code: `error_model`, since the engine failed on this model; open for the owner (`error_internal` is the
other choice).

### 11. Cancel

`cancel {job}` reaches the worker's reader thread, which sets that job's engine `CancelToken`; the engine stops at
its next encoder or decoder step, as today, and the worker replies `cancelled`. The session does not wait for that
reply: it ends `cancelled` at once, as today. The worker reads the socket on its own thread while the engine runs
on another, so a cancel never waits behind a running job. Past the grace of decision 10 the worker is killed: a
cancel can no longer be held up by a long encoder pass beyond that.

### 12. Tests

Test-first, as every change here:

- **Framing and validation** (unit, in `earful-engine-ipc` and the service's reader): every limit at and past its
  bound, unknown kinds, broken UTF-8, out-of-order replies, times outside the audio, too much text; a fuzz target
  for the service's reader.
- **A test-mode worker.** `earful-transcribe` built with `test-mode` runs the test script's scripted engine instead
  of transcribe.cpp, behind the real channel and the real sandbox. The script can make it crash with `abort()` at a
  given step (start, load, run), hang, exit, send a malformed or oversized reply, or start slowly. Test mode
  (journeys, ADR 0021) then runs through the worker too, so every journey crosses the process boundary.
- **Session tests** (service side, with the test-mode worker): a crash during transcription ends that dictation
  with `error_model` and the next dictation succeeds with a new worker; a second connection's session is
  untouched; a hang is killed after the grace; a cancel ends at once; backoff and the three-crash refusal, on the
  fake clock (`nightly-performance` design, no timing on push); a GPU crash falls back to the CPU and retries once;
  a version mismatch is refused; the model stays loaded across dictations (`loads` stays 1).
- **Sandbox self-test.** A test-only mode of the worker confines itself and then tries each forbidden thing,
  reporting each result: read a file in the home folder and in the runtime folder (`connection.json`), write to the
  models folder, open a TCP and a UDP socket, connect to the D-Bus socket, call `keyctl`, `execve` `/bin/true`,
  `ptrace` its parent, `io_uring_setup`; and the allowed things: read the model through the passed file, open a
  render node on a GPU machine. The test asserts each against the Landlock ABI the kernel reports, and runs again
  with the ABI capped at 0, 1 and 3, so the old-kernel paths are tested on CI's kernel. The release smoke test runs
  it on the built binaries.
- **Model tests** (`just model-test`): the existing suite, through the worker. Same words, the same no-speech
  baseline, CPU and (by hand, release-blocking as today) the two-GPU machine.
- **The crash journey**: the person dictates, the scripted worker aborts while transcribing, the mic shows the
  failed dictation's message, and the next dictation inserts its text. Its storyboard is compared with the board
  if one exists (AGENTS.md).

### 13. Seeing the sandbox

`earful version --json` gains `sandbox`: for the worker build the service would choose, the Landlock ABI (or
none), seccomp, and whether models outside the catalogue could load (decision 4). `serve` logs the same once at
start. Not in the protocol: no client needs it to work, and the protocol stays unchanged; a field in `hello` can
follow if a UI wants to show it.

### 14. Performance budget

Measured with the existing tooling (`just perf-run`, `metrics.json`, the nightly history), never by push-blocking
tests. New metrics:

| Metric | What | Budget |
|---|---|---|
| `worker_start_ms.cpu` | spawn to `ready`, confined, no model | at most 100 ms |
| `worker_start_ms.vulkan` | the same on a GPU machine | trend; no slower than today's probe plus 100 ms |
| `worker_restart_ms` | a crash to the next worker's `loaded` (tiny) | trend |
| `ipc_ms.5min` | sending 5 minutes of audio and getting the reply, scripted engine | at most 50 ms |

Existing metrics that must not get worse beyond the nightly tolerance, compared with the nights before the
worker: `stop_to_text_ms.{tiny,base}`, `stop_to_text_ms.base.vulkan`, `model_load_ms.{tiny,base}`,
`rtf.{tiny,base}`, `cancel_ms.transcribing` and `service_start_ms`. `rss_peak_mib` becomes the service's peak plus
the worker's, and may grow by at most 30 MiB (a second process's runtime). The model stays warm across dictations,
which a functional test checks through the `stats` counters, not a timer. The worker pull request records a
by-hand run on agentbox before and after (`no-timing-checks-on-push`: 0.1.0's by-hand perf run is the model).

### 15. The record: ADR 0024 supersedes ADR 0007

ADR 0007 says Earful runs as "at most one process per user". A worker is a second process, so the record changes;
ADR 0024 restates 0007's rules for the service and adds the worker, as ADR 0023 restated ADR 0017. One topic (the
process model), one record. The details here (messages, limits, the syscall list, the rules per path, the values)
stay in this design and the spec, not in the record (ADR 0000).

ADR 0022's "SHOULD move into a worker process" becomes a MUST in ADR 0024; that strengthens it and contradicts
nothing, so 0022 stays as it is.

**Where the record is until the owner decides.** `adr-check` fails on any Proposed record, and it runs before
every commit and every push (`lefthook.yml`), so a Proposed record in `docs/adrs/` cannot be committed without
skipping the hooks, which nobody may do. The proposed record is therefore `adr-0024.md` in this change's folder,
written exactly as it will stand in `docs/adrs/` (its relative links resolve from there). It passes `adr-check`
there with only the `adr.proposed` finding. Task 0.1 moves it to
`docs/adrs/0024-service-with-sandboxed-engine-worker.md` as Accepted (or Rejected) and sets 0007's status line to
`Superseded by [0024](…)`, in this change's pull request once the owner has decided, before it merges.

## Risks / Trade-offs

- **GPU drivers vary.** What the drivers need under Landlock is known only for the machines the spike runs on
  (Mesa on Intel, NVK, and AMD if one is at hand). A driver that needs more falls back to the CPU worker with a
  warning, which is slower but never unconfined. The spike's findings go into this design before the worker lands.
- **A deny list can miss a call.** It blocks what is known to escape or reach data; the list is reviewed with each
  engine and kernel update, and Landlock is the second wall where the kernel has it.
- **Without Landlock the person's files stay readable** to a compromised worker. It can still send them nowhere:
  no sockets, no programs, no writes outside its socket. Catalogue models only (decision 4).
- **The release grows a little** (a fourth binary) but loses two copies of the service; net smaller, measured by
  `binary_bytes`.
- **A crash during a cancel's grace kills the warm model**; the next dictation reloads it. Rare by design (5 s).
- **Two processes to keep in step**: one release folder, one version check (decision 5).
- **Development friction**: tests that run the engine need the worker binary built; `cargo test` in the workspace
  builds it, and the service's error names the missing file.

## Open Questions

For the owner:

1. Fail closed for catalogue models on kernels without Landlock (decision 4)? Proposed: no.
2. The outcome code for an engine crash: `error_model` (proposed) or `error_internal` (decision 10)?
3. The one retry after a GPU crash, on the CPU (decision 10): keep it, or fail the dictation like any crash?
4. A separate package and executable (proposed) rather than a subcommand (decision 1): agreed?
5. The shader cache: decided by measurement, with no cache preferred (decision 8). Agreed?

Left to task 1.2, the spike, before the worker is built: whether the passed file alone is enough without the models
folder rule; which files each tested GPU driver opens after confinement; the cost of no shader cache.
