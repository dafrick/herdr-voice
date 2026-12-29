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
streaming transcription later (push audio, cut a segment, finish) without a rewrite. Decision 6 does that. A review
of the first version of this design (PR #164) found gaps in the confinement and contradictions with records and
pending specs; this version answers each of them.

**Kernel floor.** Earful's oldest target is Ubuntu 22.04 (the glibc 2.35 baseline, ADR 0023), whose kernel is 5.15.
So seccomp filters with `SECCOMP_FILTER_FLAG_TSYNC` (3.17) and `close_range` (5.9) are always there. Landlock ABI 1
(5.13) is built into that kernel but may be missing from the active security modules on some distributions;
network rules need ABI 4 (6.7), device `ioctl` rules ABI 5 (6.10), and signal and abstract-socket scoping ABI 6
(6.12). ABI 7 (6.15) adds only audit-log flags, which the worker does not use.

## Goals / Non-Goals

**Goals:** the engine out of the service's address space; the worker confined as far as the kernel allows, with
a clear rule for what happens when it allows less, and no way out of the sandbox even then; a crash or a hang
costs one dictation at most; no change clients can see when nothing crashes; no measurable slowdown; an interface
that chunking and streaming fit.

**Non-goals:** chunking, streaming, GGUF or person-supplied models (each a change of its own, now possible);
confinement on macOS or Windows; the cleanup model's runtime; protocol changes beyond the one note of decision 9.

## Decisions

### 1. A separate executable in its own package, not a subcommand

The worker is `earful-transcribe`, built from a new crate `crates/earful-transcribe`. The protocol between them is
a crate `crates/earful-engine-ipc`, plain Rust with no native code, which both use. The test script's data types
move into a third small crate, `crates/earful-script` (plain Rust, `serde`), so the test-mode worker can read the
script without linking the service (decision 12). `earful` drops its `transcribe-cpp` dependency.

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

This changes ADR 0008's rule that Earful is "one binary, `earful`": the record of this change is ADR 0025, which
supersedes ADR 0008 with `earful` still the one program people run, plus engine workers it starts (decision 15).

The cost: three more crates and a second binary in the build, the release and the Nix package (decision 9);
tests that start the real worker need it built (decision 12); and the worker has to be found (decision 9). A later
cleanup worker (`add-transcript-cleanup`) would follow the same pattern with its own package.

**Where the line is.** The worker is mechanism, the service is policy:

- in the worker: loading the Whisper and voice activity models, finding the speech span, running Whisper,
  returning its segments with their times; listing the GPU devices;
- in the service: the SHA-256 and format checks (`CheckedFile`), the energy gate, choosing the GPU (`gpu_index`,
  ADR 0023), the language and the initial prompt, the per-segment no-speech rule (`silence::decide`), the
  replacement rules and everything after.

So the policy code stays tested where it is, the worker stays small, and the energy gate drops silent recordings
before any audio crosses the boundary.

### 2. Confinement on Linux, in this order

On Linux the worker confines itself as it starts (on Windows the service will apply it at creation, decision 17),
before it reads any model or any audio, and before any driver code runs.
Steps, in order:

1. **Started clean.** The service starts it from one long-lived thread of its own (decision 10), with
   `env_clear()` and the allowlist of decision 3, stdin as its end of
   the socket pair (decision 5), stdout to `/dev/null`, stderr to a pipe the service reads (decision 5), the working
   folder `/`, the service's pid as an argument (`--service-pid <pid>`, first on its command line), and the models
   folder of decision 4 (`--models <folder>`, next), since its environment cannot carry `XDG_DATA_HOME`.
2. **No inherited descriptors.** Its first act, after checking that it has one thread, is one
   `close_range(3, u32::MAX, 0)` call: every descriptor above stderr goes, whatever leaked into the service from C
   libraries without `O_CLOEXEC` (ALSA and its PipeWire or Pulse plugins, the keyring, D-Bus). The sandbox self-test
   checks that only 0 to 2 are open afterwards (decision 12). Then `setsid()` (through `rustix`): a session and process
   group of its own, with no controlling terminal, so even when `earful serve` runs in a terminal the worker cannot
   reach it through `/dev/tty`. The service therefore does not give it a process group at spawn (`process_group(0)`),
   since `setsid` fails for a group leader.
3. **Ties to the service.** `PR_SET_PDEATHSIG` with `SIGKILL`, then a check that `getppid()` is the pid it was
   given; if not, the parent died in between and it exits. The death signal fires when the parent *thread* exits,
   which is why the service starts workers from one thread that lives as long as the service.
4. **No new privileges.** `PR_SET_NO_NEW_PRIVS`. Required: seccomp needs it, and it stops a setuid program from
   gaining anything.
5. **No core dumps, no tracing.** `RLIMIT_CORE` to 0 and `PR_SET_DUMPABLE` to 0. A crash dump of the worker would
   hold the person's audio and text (ADR 0013); not dumpable also keeps other processes of the same user from
   attaching to it or reading its memory through `/proc`.
6. **Landlock**, by kernel (decision 4), while the worker still has one thread: the CPU build's rules, or the
   Vulkan build's, which also let the loader and the driver read what they need to start. Landlock confines the
   calling thread and the threads it starts later, not threads that already exist, and the drivers start threads
   while they set up a device; so the worker reads `/proc/self/task` first and applies Landlock only while it has
   one thread. Otherwise it reports Landlock as absent (decision 4).
7. **GPU set-up, Vulkan build only.** It lists the Vulkan devices (`transcribe_cpp::devices()`), which loads the
   driver, opens the render nodes and may start the driver's threads, all inside the Landlock domain of step 6. No
   model and no audio has arrived yet. Implicit Vulkan layers are off (decision 3).
8. **seccomp**, required, with `SECCOMP_FILTER_FLAG_TSYNC`, so the driver's threads get the filter too. The filter
   (decision 2a) returns `EPERM` for what it refuses (not a kill, so a library that only probes fails cleanly),
   except where it says otherwise.
9. **Report and serve.** The worker sends `ready` with what it achieved (decision 4) and starts reading jobs.

Tools: the `landlock` crate (from the Landlock maintainers) and `seccompiler` (from the rust-vmm and Firecracker
projects, pure Rust, x86_64 and aarch64, with argument filters). Both are critical dependencies (ADR 0005), audited
at tier 3 by ADR 0020 before they merge, in the worker's package only. Steps 3 to 5 and `setsid` use `rustix`,
which Earful already depends on. The engine's bindings live in `transcribe-cpp`, so the one step that needs `unsafe`
code of Earful's own is step 2.

Step 2 is the exception to rustix: rustix 1.1.6 has no `close_range`, and closing a descriptor by its number with
rustix or std takes `unsafe` code (`OwnedFd::from_raw_fd`). The owner decided (2026-12-27) to make that one call
through `libc`, which Earful already has in its lock file and which cargo-vet trusts by its publisher
(`rust-lang/libc`), and not to add a crate with a safe close by number (`nix` was proposed for that and is
withdrawn, with its audit). `libc` 0.2.191 has `close_range(first: c_uint, last: c_uint, flags: c_int) -> c_int`
on Linux with glibc, which is every Earful target: x86_64 and aarch64 `unknown-linux-gnu`, built against glibc 2.35
(ADR 0023), whose `close_range` wrapper came in glibc 2.34, so the release's ELF check (no glibc symbol newer than
2.35) passes. The kernel floor (5.15) has the system call (5.9). A raw `syscall(SYS_close_range, …)` is not needed;
a target without glibc would need it.

The call is `unsafe` only because it closes descriptors by number behind Rust's back: an `OwnedFd` that a closed
number belonged to would be closed twice. It is sound here because it is the worker's first step, in its only
thread, before any code of its own or of a library holds a descriptor. For Rust that is certain: std's start-up on
Linux only checks descriptors 0 to 2 (and opens `/dev/null` into a closed one), and glibc and the loader keep
nothing above 2, so no `OwnedFd` exists before `main`'s first statement. Code before `main` is the one gap: the
worker links C and C++ (transcribe-cpp, ggml and, in the Vulkan build, the Vulkan loader), whose static
constructors (`.init_array`) run first and could open a descriptor or start a thread. Closing a C library's
descriptor is not undefined behaviour in Rust, but a later `open` could reuse its number and the library would then
use the wrong file. The design assumes no constructor does either, and checks what it can:

- **Threads, at every start.** Before the call, the worker lists `/proc/self/task` (dropping that listing's descriptor
  before the call) and refuses to run, with the `ready` error of decision 4, if it cannot list the folder or if it has
  more than one thread. Only code before `main` can have started one, so this catches a constructor that does.
- **Descriptors, in the spike.** A constructor's descriptor cannot be told apart at run time from one that leaked
  from the service, so task 1.2 confirms, for each worker build, that nothing above 2 is open at `main`'s entry
  when the service passes none. A new native dependency, or a new release of one, is checked the same way.

The `// SAFETY:` comment states both the soundness argument and this assumption.

So the worker's library and binary targets are the one Earful code that is not `#![forbid(unsafe_code)]` (ADR 0027,
which overrides ADR 0005's rule for them alone); the library and binary targets of every other Earful package, the
service's included, are `forbid`. Integration tests and fuzz targets, the worker's included, are their own crates
and are not covered: today several have no `forbid`, and `crates/earful/tests/x11_clipboard.rs` uses `unsafe` for
`std::env::set_var` and `remove_var` (edition 2024); ADR 0027 changes nothing for them. The worker:

- is `#![deny(unsafe_code)]`, with `clippy::undocumented_unsafe_blocks` and `clippy::multiple_unsafe_ops_per_block`
  denied too, so an `unsafe` block anywhere else fails to compile and the allowed one holds one call and its
  `SAFETY` comment;
- holds the call in one function, `close_inherited_descriptors`, under the one suppression
  `#[expect(unsafe_code, reason = "…")]` (`#[expect]`, not `#[allow]`, which the repo's clippy settings refuse,
  ADR 0002; `expect` also fails if the function stops needing it);
- checks it has one thread (refusing to run if `/proc/self/task` cannot be listed or holds more than one), then
  calls `close_range(3, u32::MAX, 0)` once; a non-zero return refuses to run, with
  the `ready` error of decision 4;
- then lists `/proc/self/fd` and refuses to run (exit with the `ready` error of decision 4) if it cannot list the
  folder or if a number above 2 is open, leaving out the listing's own descriptor.

No tool can say "exactly one `unsafe` in this package", so `suppress-check` does (ADR 0002, a script only where no
tool can). It finds the library and binary targets from `cargo metadata` (targets of kind `lib` and `bin`), not
from file paths, so a `[[bin]]` with its own `path`, a `src/bin/<name>/main.rs` or a library at another path is
covered too. It reads each root wherever it is, every `.rs` file under the root's folder (other targets' roots
there too, since the library can compile one as a module) and the file each `#[path]` module names. It leaves out
the folders of other kinds' roots (`test`, `bench`, `example`, `custom-build`) when no library or binary root is in
them, and the fuzz workspace. It fails:

- if the worker's targets hold more than one `unsafe_code` suppression, or one that is at crate or module level or
  not on `close_inherited_descriptors`;
- if the `unsafe` keyword, outside comments, string literals and character literals, appears in the worker's
  targets anywhere but that function's one block (`unsafe fn`, `unsafe impl`, `unsafe trait`, `unsafe extern`,
  `#[unsafe(…)]` attributes and a second block all count; `unsafe_code` and lint names do not, since the keyword is
  matched as a whole word), or anywhere in another package's: `forbid` does not reach code expanded from another
  crate's macro, so an exported `macro_rules!` could carry an `unsafe` block into a `forbid` crate;
- if another package's library or binary root does not start with `#![forbid(unsafe_code)]`, or the worker's with
  `#![deny(unsafe_code)]` (an inner attribute before the first item; one in a nested module does not count);
- if any package's library or binary code has `include!`, or the name `include` at all (`use core::include as
  inc;` renames it), since it could bring in a file the check does not read, such as a build script's output; or a
  `#[path]` module, alone or in `cfg_attr`, the check cannot follow (inside an inline module, not on `mod name;`,
  or naming a file with out-of-line modules of its own);
- if the worker has a `#[path]` attribute, `macro_rules!` (it could repeat the one block), `include_str!` or
  `include_bytes!` other than `#![doc = include_str!("….md")]`, a build script (it needs none yet), or a
  dependency on a workspace proc-macro package, through any of its own dependencies or other members' normal ones;
- if the code it reads holds a symlink or another member's folder, or a package has a path dependency or the
  workspace a `[patch]` path that is not a member, since the check would not read what they point to.

The check catches `unsafe` code added by mistake or without review. It is not a proof against an author who sets
out to get past it: a proc macro, a third-party one or a workspace one used outside the worker, can emit `unsafe`
code that neither the compiler's `forbid` nor a text scan sees, and Rust has other ways to hide code from a scan.
Review covers our own code and the dependency audits (ADR 0020) cover third-party crates.

On today's `main` it passes: every library and binary root there is `forbid`, and the worker does not exist yet.

The spike closed by number from a `/proc/self/fd` listing (with `nix`'s `close`), with a file, a socket pair's end
and a datagram socket leaked into it on purpose: only 0 to 2 were left (decision 4a). `close_range` closes the same
numbers in one call.

### 2a. The system call filter

A deny list with argument checks. Every worker gets:

- **No sockets of any kind.** `socket`, `socketpair`, `connect`, `bind`, `listen`, `accept`, `accept4`, `sendto`,
  `sendmsg` and `sendmmsg` are refused. The worker writes its replies with `write` (through a `File`, since a
  `UnixStream` writes with `send`), so it never needs to send ancillary data, and `sendmsg` cannot be filtered by
  address (seccomp cannot look inside `msghdr`). `recvmsg` stays, since the models arrive with `SCM_RIGHTS`. With step 2
  and `pidfd_getfd` refused (below), the worker holds no socket but its channel, and cannot make or get another: that is
  what "no network" rests on, on every kernel, and it also covers D-Bus, the keyring daemon's socket and abstract Unix
  sockets.
- **No kernel keyring:** `add_key`, `request_key`, `keyctl`.
- **No programs and no new processes:** `execve` and `execveat` refused; `fork` and `vfork` refused; `clone` only
  with `CLONE_THREAD` and without any `CLONE_NEW*` flag; `clone3` returns `ENOSYS`, so the C library falls back to
  `clone`, whose flags the filter can read.
- **No reach into other processes:** `ptrace`, `process_vm_readv`, `process_vm_writev`, `process_madvise`,
  `process_mrelease`, `pidfd_open`, `pidfd_getfd`, `pidfd_send_signal`, `tkill`, `rt_sigqueueinfo` and
  `rt_tgsigqueueinfo` refused; `kill` and `tgkill` allowed only when their pid argument is the worker's own pid, fixed
  when the filter is installed, so `kill(0, …)` (its group) and `kill(-1, …)` (every process of the user) are refused
  too. Landlock's signal scoping (ABI 6) is a second wall where the kernel has it.
- **No limits or scheduling of other processes:** `prlimit64`, `sched_setaffinity`, `sched_setscheduler`,
  `sched_setparam`, `sched_setattr` and `migrate_pages` allowed only when their pid argument is 0 or the worker's
  own pid; `setpriority` and `ioprio_set` only for a single process (`PRIO_PROCESS`, `IOPRIO_WHO_PROCESS`) with
  pid 0 or its own. The kernel checks these by user, not by dumpability, so without this rule the worker could set
  the service's `RLIMIT_NOFILE` or `RLIMIT_CPU` and bring it down. A library that sets another of the worker's
  own threads by its thread id gets `EPERM`; the nightly `SECCOMP_RET_LOG` run shows whether the engine does.
- **No terminal tricks:** `ioctl` with `TIOCSTI` or `TIOCLINUX` refused. The rule compares only the low 32 bits
  of the request, as the kernel does (seccompiler's `Dword` comparison); comparing all 64 bits lets a request with
  upper bits set through, the known bypass of Flatpak's CVE-2019-10063. With no controlling terminal (step 2) this
  is the second wall.
- **No way past the filter or out of the namespace:** `io_uring_setup`, `io_uring_enter`, `io_uring_register`
  (io_uring would open sockets and files past this filter), `unshare`, `setns`, `mount`, `umount2` and the new
  mount API (`open_tree`, `open_tree_attr`, `move_mount`, `fsopen`, `fsconfig`, `fsmount`, `fspick`,
  `mount_setattr`), `pivot_root`, `chroot`, `bpf`, `perf_event_open`, `userfaultfd`, `kexec_*`, `init_module`,
  `finit_module`, `delete_module`, `personality`, `seccomp`, `lsm_set_self_attr` (its own security labels), `prctl`
  with `PR_SET_DUMPABLE` set to anything but 0.
- **No path truncation:** `truncate` refused everywhere (Landlock covers it only from ABI 3).
- **A call with another architecture's numbers** kills the process. seccompiler's own check of the `arch` field
  catches only i386 calls (`int 0x80`, `AUDIT_ARCH_I386`) on x86_64. x32 calls carry `AUDIT_ARCH_X86_64` too and
  differ only by `__X32_SYSCALL_BIT` (0x40000000) in the call number, which seccompiler never checks, so with a deny
  list they would pass every rule (`modules/earful/supply-chain/reviews/sandbox.md`, F-S1). On x86_64 the worker
  therefore installs a short hand-written program of its own before any other filter: the same `arch` check, then a
  kill when the call number is 0x40000000 or more, as libseccomp does (condition S1 of that audit). A test runs the
  program over a `seccomp_data` with an x32 `socket` number and expects the kill. aarch64 has no such mode.

The worker also gets the **write filter**, in two halves. Its **metadata half** is in every build, the Vulkan one
included:

- `chmod`, `fchmod`, `fchmodat`, `fchmodat2`, `chown`, `fchown`, `lchown`, `fchownat`, `utime`, `utimensat`,
  `utimes`, `futimesat`, `setxattr`, `lsetxattr`, `fsetxattr`, `setxattrat`, `removexattr`, `lremovexattr`,
  `fremovexattr`, `removexattrat` and `file_setattr` refused;
- `ioctl` with `FS_IOC_SETFLAGS` or `FS_IOC_FSSETXATTR` refused, which change a file's inode flags through a
  descriptor opened only to read, as `file_setattr` does by path.

Landlock cannot stand in for this half: no ABI up to 7 has a right for a file's mode, owner, times, extended
attributes or flags, so a process under a ruleset that allows no path at all can still `chmod`, `utime` and
`setxattr` any file its user owns. Neither GPU driver needs these calls: under `strace -f`, the confined Vulkan
worker made none of them on agentbox's Intel P630 (ANV) and Quadro M2200 (NVK), with an empty shader cache and with
a warm one (task 4.3, 2026-12-28).

Its **content half** is in the CPU builds only, whether or not Landlock is there, since they write no file at all:

- `open` and `openat` with `O_WRONLY`, `O_RDWR`, `O_CREAT` or `O_TRUNC` refused; `creat` refused; `openat2`
  returns `ENOSYS` (its flags are in a struct the filter cannot read), so the C library falls back to `openat`;
- `rename`, `renameat`, `renameat2`, `link`, `linkat`, `symlink`, `symlinkat`, `unlink`, `unlinkat`, `rmdir`,
  `mkdir`, `mkdirat`, `mknod` and `mknodat` refused.

The list is checked against the kernel's system call table on each change of it, and was last against 6.18's
(numbers up to 469): every call added since 5.10 that reaches another process, a file or the mounts is on it. The
others are reads (`faccessat2`, `getxattrat`, `listxattrat`, `file_getattr`, `statmount`, `listmount`,
`lsm_get_self_attr`, `lsm_list_modules`, `cachestat`), the worker's own memory and waits (`memfd_secret`, `mseal`,
`map_shadow_stack`, `set_mempolicy_home_node`, `epoll_pwait2`, the `futex_*` calls), Landlock, which the worker
applies before the filter, and `quotactl_fd`, which changes nothing without a capability. A test names the list, so
the code and this section change together.

The Vulkan worker needs to open render nodes read-write and to create, write and remove files in its shader cache,
so it cannot have the content half; Landlock covers those calls instead. It runs only with Landlock filesystem
rules, and the service uses a CPU build where they are missing (decision 4). `ready` reports `writes` only for the
content half, so the Vulkan build leaves it out.

A deny list, not an allowlist: ggml, its thread pool and the GPU drivers make many calls (`ioctl` on the render
node, `mmap`, `futex`, `clone` for threads) that change with each driver and library version. An allowlist would
break dictation on a driver update; the deny list blocks what an attacker needs to leave the process or reach the
person's data, and each of its claims ("no socket", "no writes") rests on a short list that can be enumerated. The
list lives in one place, is tested (decision 12), is re-read on every engine bump, and a nightly run with
`SECCOMP_RET_LOG` over the model and GPU tests lists the calls the engine really makes (task 6.4), so an allowlist
stays possible later.

Rejected:

- **bubblewrap, firejail, systemd-run or minijail** around the worker: not installed everywhere, often blocked by
  user namespace limits (Ubuntu 24.04 restricts unprivileged user namespaces), and one more program to trust.
- **A network namespace** (`unshare(CLONE_NEWNET)`): needs an unprivileged user namespace, which many systems turn
  off; seccomp gives the same result for a process that needs no sockets.
- **A seccomp allowlist**: see above.
- **A memory limit** (`RLIMIT_AS`): GPU drivers map large address ranges, and the large models need gigabytes; an
  out-of-memory kill of the worker already costs only its dictation.

### 2b. The service protects itself too

The service sets `PR_SET_DUMPABLE` to 0 on itself at start. Its `/proc/<pid>/mem`, `environ` and `fd` are then
closed to every other process of the same user, the worker included, wherever Yama's `ptrace_scope` is 0 (the
default on several distributions). seccomp's `ptrace` rule does not cover writing to `/proc/<pid>/mem`; this does,
and it also keeps the service's memory (audio, text, the token) out of core dumps. Debug and test-mode builds stay
dumpable: the tests' watchdogs, their leftover checks and `scripts/dev.ts` reaping find a service by its environment,
which nothing could read otherwise, and a leaked service would go unnoticed. Release builds are optimised and have
no test mode (the release build and `release-features-check` refuse one), and the release smoke test checks that the release service's
`/proc/<pid>/environ` and `mem` are closed to another process of its user (task 4.6).

### 3. The worker's environment

The worker starts with an empty environment plus only what the Vulkan loader needs to find the driver:
`XDG_DATA_DIRS`, `XDG_CONFIG_DIRS`, `VK_DRIVER_FILES`, `VK_ICD_FILENAMES`, `VK_ADD_DRIVER_FILES`, and
`GGML_VK_VISIBLE_DEVICES`, which ADR 0023 keeps as the person's way to narrow the list. The service adds
`VK_LOADER_LAYERS_DISABLE=~implicit~`, so overlay layers that other programs install (screen recorders, game
overlays) are not loaded into the worker, with `VK_LOADER_LAYERS_ENABLE=VK_LAYER_MESA_device_select`, the one
implicit layer kept, since it sets the device order `gpu_index` relies on (decision 4a), and the shader cache
settings of decision 8.

The `VK_*_FILES` variables can make the loader load any driver library the person names. That is within the threat
model: it is the person's own environment, and the threat this change answers is a hostile model file, not the
person. They are passed so a driver manifest outside the standard folders is found. Confined, only the manifest
gets a read rule (decision 4): the driver library it names must be under the library folders of decision 4
(`/usr/lib*`, `/lib*`, `/nix/store`, `/run/opengl-driver`), and a driver installed elsewhere, such as in the home
folder, does not load in the worker; the service then uses a CPU build.

So no `TRANSCRIBE_*` variable can reach the engine however the service was started, and no `LD_PRELOAD`,
`LD_LIBRARY_PATH`, `HOME`, `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`. Without `LD_LIBRARY_PATH`, a machine
that finds `libvulkan.so.1` only that way cannot start the Vulkan worker; the service then uses a CPU build and logs
why (the worker's start failed with the loader's message). The re-exec of `serve` without `TRANSCRIBE_*`
(`switch-to-transcribe-cpp` design 4) became unnecessary once the service no longer linked the engine; it went
with the engine (task 4.4), with its requirement. The CPU builds get no variables at all.

The worker checks this too, after the steps of decision 2 that come before Landlock: it cannot clear its own
environment without `unsafe` code (`std::env::remove_var`), so it refuses to run, naming the variables, when its
environment holds any its build does not take. For the CPU builds that is any variable at all; the Vulkan build
will take the list above.

The thread count comes from the service in the `load` message (today's rule, half the CPUs the service may use), so
the worker reads nothing from `/sys` or `/proc` for it.

### 4. Landlock rules and the policy when the kernel has less

**Filesystem rules, CPU build** (Landlock ABI 1 and later):

| What | Access |
|---|---|
| The models folder (`$XDG_DATA_HOME/earful/models/`) | read files |
| everything else | nothing |

**Filesystem rules, Vulkan build**, applied before the driver loads (decision 2, step 6):

| What | Access |
|---|---|
| The models folder | read files |
| The Vulkan loader's manifest folders: `/usr/share/vulkan`, `/etc/vulkan`, and `<dir>/vulkan` for each `<dir>` in `XDG_DATA_DIRS` and `XDG_CONFIG_DIRS` (never the entries themselves, which can be in the home folder, such as `~/.nix-profile/share` or Flatpak's exports); unset or empty, the loader's defaults (`/usr/local/share:/usr/share`, `/etc/xdg`) | read files and folders |
| Each absolute entry of `VK_DRIVER_FILES`, `VK_ICD_FILENAMES` and `VK_ADD_DRIVER_FILES`, file or folder, as given (decision 3). A folder entry such as `VK_DRIVER_FILES=/home/me` lets the worker read all of it; these come from the service's own environment, and whoever can set that can already `LD_PRELOAD` the service, so this is within decision 3's threat model, as is a `<dir>/vulkan` the person made a link | read files and folders |
| The system library folders (`/usr/lib*`, `/lib*`; on NixOS `/nix/store` and `/run/opengl-driver`), since a driver `dlopen`s its own dependencies (libLLVM, libdrm, libstdc++, zlib, expat) from there and not only from the folder its manifest names, and on NixOS each of them is its own store path | read files and folders |
| `/etc/ld.so.cache`, which `ld.so` reads on every `dlopen` | read files |
| `/sys/dev/char`, `/sys/bus/pci`, the PCI device folders (`/sys/devices/pci*`) and `/sys/devices/system/cpu` (read while the Vulkan driver starts: Mesa's CPU detection) | read files and folders |
| `/etc/drirc`, `/usr/share/drirc.d` | read files |
| `/dev/dri` itself, which libdrm lists to find the render nodes | read the folder only |
| `/dev/dri/renderD*` (never `/dev/dri/card*`) | read and write files, and `ioctl` on devices (ABI 5) |
| NVIDIA's device files where they exist: `/dev/nvidia0` to `/dev/nvidiaN`, `/dev/nvidiactl`, `/dev/nvidia-uvm` (never `/dev/nvidia-modeset`, the display control, nor `/dev/nvidia-caps/`); not tried yet, no NVIDIA driver at hand | read and write files, and `ioctl` on devices (ABI 5) |
| The shader cache folder of this Earful version, `$XDG_CACHE_HOME/earful/shader-cache/<version>/` (decision 8) | beneath that folder only: read and write files, read folders, make regular files and folders, remove files and folders, truncate (ABI 3); not make symbolic links, FIFOs, sockets, block or character devices, and no `REFER` (no rename or link across folders) |
| everything else | nothing |

The rows are the spike's output on agentbox (decision 4a), except the FHS rows (`/usr/lib*`, `/lib*`,
`/etc/ld.so.cache`, the drirc files), not tried yet since agentbox runs NixOS, and the NVIDIA row. No row needs
Landlock's execute right: `dlopen` maps libraries with read access alone.

What the read rows expose: on an FHS system, the library and `/sys` folders hold nothing of the person's (no home
folder, no runtime folder). On NixOS, `/nix/store` is world-readable and is everyone's software at once; it can also
hold files a person's configuration put there, such as home-manager's generated dotfiles, and anything put into a
Nix expression by mistake, secrets included. Narrowing the rule to the driver's closure (the store paths that
`/run/opengl-driver`, the ICD manifests and the worker's own libraries resolve to, with their dependencies) would
close that, but needs the worker to walk the libraries' `RUNPATH`s; it is left for later, and until then the Vulkan
worker on NixOS can read the whole store.

The CPU worker gets no `/sys` row. In the spike only the Vulkan driver's start read `/sys/devices/system/cpu`; a
confined run on the CPU read none of `/sys`, only `/proc/cpuinfo`, which Landlock refused without harm (the same
text), so the CPU table stays the models folder alone.

**The models folder rule.** The engine loads a path, and the worker hands it `/proc/self/fd/<n>` of the file the
service sent (decision 7). That reopens the file, and Landlock checks a reopen against the file's real place, so
the models-folder rule is almost certainly needed. transcribe-cpp 0.6.0 loads only from a path (`Model::load`,
`Model::load_with`); if it can load from a buffer or a reader (now or by an upstream request, task 1.3), the worker
`read()`s the passed descriptor instead and needs neither the models folder nor `/proc`. Models already load with
`no_mmap`, so reading into memory costs nothing extra.

**Network and scope rules** where the kernel has them: TCP bind and connect denied (ABI 4), abstract Unix sockets
and signals to processes outside the sandbox denied (ABI 6). seccomp already blocks every socket and every signal
outside the worker, so these are a second wall, not the first.

**When the kernel has less.** The worker applies the highest Landlock ABI the kernel offers, and reports in `ready`
what it got: the Landlock ABI (or none, also when step 6 found more than one thread), and that seccomp,
no-new-privileges and the write filter are on. The policy:

- **Required everywhere:** a separate process, no inherited descriptors, no-new-privileges, the clean environment,
  no core dump, and seccomp. Every supported kernel has these. If the worker cannot apply one, it refuses to run;
  the service treats that as a broken install (decision 10a).
- **The CPU worker without Landlock** still runs catalogue models, with seccomp and the write filter: no network,
  no keyring, no programs, no signals or tracing of other processes, no file it can write, no service memory it
  can reach (decision 2b). It can still read the person's files and the environment of their other processes
  (`/proc/<pid>/environ`). Its only way out is the transcript: the service types it into a herdr pane, often a
  coding agent that sends it on to a remote model. The per-second text limit of decision 5 bounds that channel,
  and a key or a token still fits through it, so the limit stays at about what speech produces. It cannot change
  anything. `serve` logs a warning once per start, and `earful version --json` reports it (decision 13).
  The catalogue's `.bin` models are hash-checked and their loaders were found hardened by the audit, so refusing
  dictation there would cost more than it protects.
- **The Vulkan worker without Landlock** (or with more than one thread at step 6) is not used: the service uses a
  CPU build and logs why, as for a driver that cannot run confined.
- **Required for anything else:** a model from outside the catalogue, any GGUF model, and any model the person
  supplies MUST NOT be loaded unless the worker reports Landlock filesystem rules (ABI 1 or later) on top of the
  rest. This change adds that check, though nothing in the catalogue needs it yet, so the change that brings the
  first such model finds the rule in place.

A test-only switch makes the worker apply at most a given ABI, so the tests cover the old-kernel paths on a new
kernel (decision 12). It is `--landlock-abi <n>` after `--models`, in test-mode builds only.

How the worker applies it (task 3.2, and the audit's conditions L1 to L3 in `supply-chain/reviews/sandbox.md`):

- It asks for the rights of the newest ABI `landlock` 0.4.8 knows (10), best effort, so the kernel's own ABI is
  what applies. The rights above 7 (UDP, connecting to a Unix socket by path) only refuse more, and the CPU worker
  needs none of them. TCP rules are asked for only from ABI 4 and scopes from ABI 6 (decision 4a).
- `ready` reports what the kernel's answer (`RestrictionStatus`) says took effect, never that `restrict_self()`
  returned `Ok`: no ABI and no Landlock entries when the ruleset is not enforced; otherwise the lower of the ABI
  asked for and the kernel's, with `reads` from ABI 1, `network` from 4 and `scope` from 6. "Landlock filesystem
  rules" above means `reads` is there.
- The models folder's rule is built from a descriptor the worker opens itself (`PathFd::new`), and a folder it
  cannot open refuses to run, on every kernel, so a needed rule is never left out without a word.
  `path_beneath_rules()`, which drops a path it cannot open, is only for optional rows (the Vulkan build's).
- `landlock::Erratum::current()` is never called: it is unsound in 0.4.8 on kernels that report an erratum it
  does not know, agentbox's included. The worker's `clippy.toml` bans it until a delta audit of the release that
  carries the fix (upstream #153).
- The test-mode worker also reads its test script's folder (the script and its gates), with the same kind of rule;
  so the script must be an absolute path in a folder of its own, never the root.

**Later, on ABI 8 and above: all threads at once.** Landlock ABI 8 adds `LANDLOCK_RESTRICT_SELF_TSYNC`
(`all_threads()` in the `landlock` crate), which restricts every thread of the process in one call, as seccomp's
`TSYNC` does. With it, step 6 would no longer depend on the worker having one thread, so a driver or a library that
starts a thread before step 6 would not cost the Vulkan worker its Landlock. This change does not use it: agentbox
reports ABI 7, the one-thread check holds on every driver tried (decision 4a), and ABI 7 and below still need the
check. A later change may use it where the kernel has it, keeping the one-thread rule below ABI 8.

### 4a. What the spike found (task 1.2, agentbox, 2026-12-26)

A throwaway program in the shape of the worker (not merged) ran transcribe-cpp 0.6.0's Vulkan build with the rules above
and the filter of decision 2a, with `landlock` 0.4.8 and `seccompiler` 0.5.0, on agentbox: NixOS, kernel 6.18.63
(Landlock ABI 7, errata mask 15; an earlier version of this section said ABI 6, corrected by the audit in
`modules/earful/supply-chain/reviews/sandbox.md`), an Intel HD Graphics P630 (Mesa ANV 26.1.8) and a Quadro M2200 (Mesa
NVK). Strace recorded every file call.

- **The GPU runs confined, on both drivers.** `devices()` lists both GPUs inside the Landlock domain, the model loads
  through `/proc/self/fd/<n>`, and `base.en` and `tiny.en` give the same text as unconfined, at the kernel's ABI and
  capped at 1, 3, 4 and 5. The self-test's checks refuse as planned: reading `/etc/passwd`, creating a file, TCP and
  Unix sockets, spawning `/bin/sh`, `kill` of the parent, `/dev/tty`.
- **The models-folder rule is needed.** Without it the reopen through `/proc/self/fd/<n>` is refused and the load
  fails, so with 0.6.0's path load the rule stays (decision 4; task 1.3 asks upstream for more).
- **One thread throughout set-up.** The worker has one thread before and after `devices()` on both drivers; ggml
  starts its threads at the first run. Landlock before the driver (step 6) costs nothing.
- **What Landlock refused and nothing missed**: `/proc/meminfo`, `/proc/cpuinfo` and
  `/proc/sys/dev/i915/perf_stream_paranoid`. `/dev/dri/card0` and `/dev/udmabuf` fail unconfined too (file
  permissions). `/proc` is closed after step 6, so the thread check reads `/proc/self/task` before it.
- **What the filter refused and nothing missed**: Mesa's Intel driver sets its shader compiler thread to
  `SCHED_BATCH` and nice 19 by thread id (`sched_setscheduler`, `setpriority`), which the pid rule refuses, as
  decision 2a expected. `clone3` gets `ENOSYS` and glibc falls back to `clone` with `CLONE_THREAD`. No other call
  of the engine or the drivers was refused.
- **Order of the filters.** The deny list refuses `seccomp` itself, so the `ENOSYS` filter (`clone3`, `openat2`) is
  installed first and the deny list last, or both go into one program.
- **The `landlock` crate refuses an empty access set** even in best-effort mode (network rules below ABI 4, scopes
  below ABI 6), so the worker asks for those only from the ABI that has them.
- **Implicit layers decide the device order.** With `VK_LOADER_LAYERS_DISABLE=~implicit~` alone, Mesa's
  `VK_LAYER_MESA_device_select` is off and the loader lists the NVK GPU first, so `gpu_index` (ADR 0023) would
  choose it instead of the integrated GPU it chooses today. Adding
  `VK_LOADER_LAYERS_ENABLE=VK_LAYER_MESA_device_select` restores today's order with every other implicit layer still
  off, so decision 3 sets both.
- **Worker start**: `devices()` takes 50 to 110 ms; the first process after a long idle took 1.5 to 2 s.
- **The cold first run without a shader cache** (decision 8), `base.en` on the 5 s speech fixture, three fresh
  confined workers each, against a cache folder of the worker's own (allowed by a Landlock rule, which works):

  | GPU | first run, no cache | first run, warm cache | later runs |
  |---|---|---|---|
  | Intel P630 (chosen by default) | 2.93 s | 1.54 s | 1.50 s |
  | Quadro M2200, NVK | 7.40 s | 2.93 s | 2.93 s |

  Without a cache, every new Vulkan worker (each service start, also after an idle exit, and after every crash)
  makes its first dictation 1.4 s slower on the Intel GPU and 4.4 s on NVK, far past the 300 ms of decision 8; the
  owner then chose a cache folder of Earful's own (decision 8).
- **Inherited descriptors** (step 2): with a file, a socket pair's end and a datagram socket leaked into the spike
  on purpose (descriptors 3, 4 and 6), listing `/proc/self/fd` and closing every number above 2 left only 0 to 2,
  and the GPU run that followed worked. The spike closed them one by one with `nix`'s `close`; the worker does it
  with one `close_range` (decision 2).
- **At `main`'s entry, for each worker build** (task 1.2, 2026-12-28, transcribe-cpp 0.6.0, on the worker of task
  3.2): stopped at `main` in gdb 17.2, with only standard streams passed, the CPU build (release and debug profiles)
  and the test-mode build each had descriptors 0 to 2 open and nothing above, and one thread in `/proc/<pid>/task`.
  So no static constructor of transcribe.cpp or ggml keeps a descriptor or starts a thread. The Vulkan build
  (release and debug, linking `libvulkan.so.1`), checked the same way on the worker of task 3.2's Vulkan rows, also
  had descriptors 0 to 2 and one thread. The v3 build (release, from the release build of task 5.1; 2026-12-29, gdb
  17.2), stopped at its `main` (the address `__libc_start_main` was given, after the constructors ran), also had
  descriptors 0 to 2 and one thread.

Not covered yet: NVIDIA's proprietary driver and AMD (no such GPU at hand), and an FHS distribution's library
folders.

### 5. The channel: a socket pair, framed messages

The service makes a Unix stream socket pair and gives one end to the worker as its stdin (`Stdio::from` an
`OwnedFd`, no `pre_exec` and so no `unsafe`). A stream rather than a packet socket, so the same framing works on
macOS later.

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

**Descriptors.** Exactly one descriptor travels with each `load` frame, attached to its first byte. The worker
receives with `MSG_CMSG_CLOEXEC`, and refuses (exits) on `MSG_CTRUNC`, on a `load` frame without exactly one, and on
a descriptor attached to any other frame. The service reads the worker's frames with plain `read`, so any
descriptor the worker might attach is dropped by the kernel unread; and the worker cannot send one anyway
(decision 2a).

**Trust runs one way.** The service trusts nothing the worker says: the worker is the process a hostile model may
control. The service's reader checks every frame's length before reading it, refuses an unknown kind, an oversized
body, invalid UTF-8, a reply for a job it did not send or out of order, a segment whose times fall outside the audio
it sent, more text than speech can produce and more segments than that, and a control character in the text
(Whisper produces none, and the text is typed into a terminal) or in any string the service logs or shows (the
version, device names, error messages); a `loaded` that does not fit its load (a GPU when the load named none, a
multilingual voice activity model). The text bound is tight on purpose, about
what fast speech produces (25 characters per second of audio plus 64 per job, and 1 segment per second plus 4; the
model tests' fixtures run at 8 to 15 characters per second: `speech.wav` 8.4, `en-raven.wav` 12.0,
`de-erlkoenig.wav` 15.4), because the transcript is the only way out of a
compromised worker (decision 4). Any violation is treated as a crash: the worker is killed and the job fails
(decision 10). This reader is a fuzz target next to `hello` and `request` (ADR 0005: inputs from outside have limits
and are validated; the parser is fuzzed).

**The service never blocks on the worker.** Each worker has a reader thread and a writer thread in the service;
the async runtime only exchanges messages with them over bounded channels. A write that does not complete within
the grace of decision 10 (a worker that stopped reading) counts as a hang.

The worker checks the service's frames too, but only to fail cleanly: a malformed frame from the service is a bug,
and the worker exits.

**The worker's stderr** is untrusted output too. It goes to a pipe the service reads on its own thread, never to
the service's stderr directly: each line at most 512 bytes, at most 20 lines a second (the rest dropped and
counted), control characters removed, and written to the service's log with an `earful-transcribe:` prefix. The
engine's own logging is off (`switch-to-transcribe-cpp` design 9), so normally the worker writes only its own
start and sandbox lines.

**Versions.** The first message is the worker's `ready`, with its version and the IPC version. The service accepts
only its own Earful version: worker and service always come from the same release folder (decision 9), and a
mismatch means a broken install (decision 10a).

**Pinned builds** (decided by the owner, 2026-12-28). A version is only what the worker says, so the service also
checks the bytes: it refuses a worker build whose SHA-256 is not the one of the exact build it was released with.
The hashes are a list in sha256sum's form beside the worker builds, `earful-transcribe.sha256` in the folder they
are found in (`libexec/` in the tarball, `$out/libexec/earful/` in the Nix package), written when the tarball is
packed or the package installed, after every build exists, so the release workflow's separate build jobs need no
change. The list adds no key and no rule on owners or modes. The service reads it and hashes every build at start,
before it serves, so the list is trusted as `earful` itself is when it starts: whoever could replace the list and a
build together by then could have replaced `earful`. At start, the service:

- opens each worker build once, hashes what it opened and keeps it open. Every start of that build, for the
  service's life, runs the opened file (`/proc/self/fd/<n>`), so the file that runs is the one hashed, even if its
  path is changed later. Rewriting a build in place, through the inode that was opened, would run, but it needs
  write access to that file, which is the same access as replacing `earful`. Without `/proc` the builds can be
  neither checked nor run so: `earful version --json` says that `/proc` is not mounted (`no_proc`);
- **follows links** (shown to the owner, who raised no objection): a worker build that is a link is accepted when
  the file it leads to has the listed hash, since that file is what was hashed and what runs;
- treats as a broken install, for every build and with the file named (decision 10a): a `libexec/` or
  `libexec/earful/` folder without the list or with one it cannot read (whether `earful` or a service variant in
  `libexec/` found it), a listed build that is missing, a hash that differs, and a worker build in the folder that
  the list does not name. `earful version --json` reports it and exits with an error (`broken_install`), so the
  mod's install check refuses such a release with a message to reinstall (task 4.5); a dictation ends with
  `error_internal`. A listed build that refuses to run on this machine is not a broken install, since
  reinstalling cannot help: its own last line "earful-transcribe: refusing to run: …" (seccomp or Landlock
  missing), `SIGILL` (a CPU it cannot use), or a system that will not execute it (a `noexec` mount, no execute
  permission). `version --json` says the speech engine cannot run on this system (`worker_unavailable`); any other
  failure of a listed build is a broken install;
- **runs the development and `cargo install` layout unpinned** (shown to the owner, who raised no objection): the
  worker next to `earful` has no list, so whatever `earful-transcribe` is there runs, and `earful version --json`
  says the worker is not pinned. A folder that has a list is checked in every layout, and the development layout
  is refused wherever a release folder before it (`libexec/`, `../libexec/earful/`) is there, whatever it holds,
  or cannot be looked at, so a worker moved next to `earful` beside one does not run unpinned. Neither Cargo's
  `target/<profile>/` nor `cargo install` has one.

The message list (names illustrative; the code decides the spelling):

| From | Message | Meaning |
|---|---|---|
| worker | `ready {version, ipc, devices, cpu_features, sandbox}` | started and confined; the GPU devices (Vulkan build); the CPU features its ggml was built for (decision 13); what confinement it achieved |
| service | `load {role, file id, device, threads}` + fd | load the Whisper or voice activity model from this open file onto this device; the same key means it is already loaded |
| worker | `loaded {role, file id, backend, multilingual}` / `load_failed {role, file id, message}` | the file id, so the service matches the reply to its load; `multilingual`, since the language rule needs it and only a loaded model knows |
| service | `begin {job, mode, language, prompt, vad}` | a new job; `mode` is `whole` here (decision 6) |
| service | audio frames `{job, seq, samples}` | |
| service | `cut {job, seq}` | the audio up to `seq` is one closed segment (decision 6) |
| service | `finish {job}` | no more audio |
| worker | `segment {job, seq, span, segments}` / `no_speech {job, seq}` | one closed segment's result: the speech span the voice activity model found and Whisper's segments with times |
| worker | `done {job}` / `failed {job, message}` / `cancelled {job}` | |
| service | `cancel {job}` | stop this job at the engine's next step |
| service | `shutdown` | release the models and exit |
| worker | `stats {loads, vad_loads, inferences, aborts}` | test and perf builds only: the counters tests read today; from a worker the service did not start for tests or measurements, a violation |

### 6. Jobs that can grow into chunks and streams

The second opinion asked that the interface carry chunked or streaming transcription later without a rewrite, and
the owner made that a requirement (2026-12-25: "we must"; ADR 0024). So the unit is a **job** that is fed
incrementally, not a call that takes a whole recording:

- **Today (`mode: whole`).** The service sends `begin`, the recording's audio frames and `finish` when the person
  stops. The worker treats `finish` as the one `cut`: it finds the speech span, runs Whisper once and replies
  `segment` then `done`. Exactly today's behaviour, one segment per recording (ADR 0015).
- **Chunked transcription (`add-chunked-transcription`).** The service's `segment` stage sends audio frames while
  recording and a `cut` at each pause it chose. The worker transcribes each closed segment at once and replies
  `segment` for it, in order; the service joins the texts. The carry-over prompt (that change's design 2) is a
  field of `cut`, since the service holds the joined text. Memory stays bounded: the worker drops a segment's
  audio once it has run, and the audio caps below hold for chunks as for whole recordings.
- **A streaming model** (Nemotron, the non-goal of `switch-to-transcribe-cpp`): `mode: stream` maps onto
  transcribe.cpp's `Session::stream` (begin, feed, finalize), with `segment` replies as the engine commits text.
- **A live voice activity stream** for pauses and stopping on silence (`add-dictation-pause`,
  `add-stop-on-silence`): a job with `mode: vad`, whose replies are the speech probabilities per frame. Those
  changes planned to run Silero in the service; after this change every use of the engine goes through the worker,
  which their designs must say (task 8.1).

What this change builds is only `whole`. The others are listed so the message shapes do not need to change: a job
id on every message, sequence numbers on audio, `cut` separate from `finish`, results per segment. Partial
hypotheses are not needed, since live text is not a goal. The worker refuses any mode it does not know with
`failed`. Jobs run one at a time, in the order they began, which is what a queue of dictations
(`add-send-immediately`) needs. A job begins only after the one before it got `finish` or `cancel` (or ended with
`failed`): one job is fed at a time, while earlier ones may still wait to run. The service's `Checker` refuses to
begin a job otherwise, and the worker treats such a `begin` as a protocol break.

**The worker always reads.** Its reader thread never waits for the job loop, so a `cancel` reaches a running job
however much of the next job's audio comes first (decision 11), and the service's writes never wait on a busy
engine. Memory is bounded instead by caps on everything the worker reads and has not yet dealt with, counted in
samples. An audio frame is charged its samples and a fixed charge, so that empty frames count too; a control frame a
fixed charge and the bytes of its strings (the prompt of `begin` and `cut`, the language), and a `begin` also the
`finish` and `cancel` of its job, so a job at its cap can still end. A job holds at most the longest recording
(`limit_s` at most 30 minutes) and a minute more, and the worker holds at most twice that in all, one job running
while the next records. At most four `load` frames, each with its descriptor, wait at once. Audio and cuts come only
for the newest job, and the service sends nothing more for a job after its `cancel`. The service's `Checker`
refuses to send past any of this, counting each frame until its reply comes (a `begin` until its job ends); the
worker counts each until it has run it or taken it from the reader. That is never more, but for a job the worker
ended early (`failed`, or `cancelled` at its token): the service frees it all at the reply, while the frames it sent
before reading the reply still wait in the worker. Only the worker's current job ends early, and its late frames all
come before the next `begin`, so they are at most one job's cap, and the worker's cap on what it holds is one job's
cap more than the service's. Past a cap the service has broken the protocol and the worker exits. Memory is then
bounded by the caps, whatever the service sends.

### 7. Models handed over as open files

The service opens and checks the model as today (`CheckedFile::open`: identity, SHA-256 check by identity, magic)
and sends that open file to the worker in `load`, with its identity. The worker passes `/proc/self/fd/<n>` to the
engine (or reads the descriptor itself, decision 4), so the engine parses the very file that was checked; the
worker never opens a model by name and never sees the models folder's names. The worker closes the descriptor
after the load.

**The cache.** The worker keeps one loaded Whisper model and one voice activity model across dictations, as
today's worker thread does, each keyed by (role, file identity, device, thread count). A `load` with the key that
is loaded costs nothing; another key drops the old model first, so two never share memory. The service sends `load`
at the start of a dictation (`preload`), so a cold load still overlaps with speech (ADR 0007), and again before
`begin`, which the worker answers at once when nothing changed. After the load the service checks again that its
open file is unchanged (`OpenModel::unchanged`), as today, and drops the job if it changed.

### 8. The GPU in the worker

The Vulkan build lists the devices inside its Landlock domain (decision 2, steps 6 and 7) and sends them in
`ready`. The service chooses the device with today's rule (`gpu_index`, ADR 0023) and names it in `load`. If the
load on the GPU fails, the worker loads on the CPU, as today, and says so in `loaded`. `backend = "cpu"` in the
config means the service starts a CPU build of the worker (decision 9).

**Shader cache.** Mesa writes compiled GPU programs to `~/.cache/mesa_shader_cache`, NVIDIA's driver to its own
cache. The worker has no access there. ggml-vulkan compiles its pipelines when a model first runs, after
confinement, and without a cache every new Vulkan worker's first dictation is 1.4 s slower on the Intel GPU and
4.4 s on NVK (decision 4a). So, decided by the owner on 2026-12-26 (replacing the "no cache" of 2026-12-25): the
Vulkan worker keeps a shader cache in a folder of Earful's own, `$XDG_CACHE_HOME/earful/shader-cache/<version>/`,
and nowhere else:

- the service creates the folder before it starts a Vulkan worker and names it to the driver
  (`MESA_SHADER_CACHE_DIR`, and NVIDIA's `__GL_SHADER_DISK_CACHE_PATH`); the worker's Landlock rule allows that folder
  alone (decision 4);
- **cleared on every version change**: the folder is per Earful version, and the service removes every other
  version's folder when it creates its own, so nothing a worker of another version wrote is read. The version is in
  the path, not in a file inside the folder, which the worker could rewrite;
- **cleared after any GPU crash** (decision 9), after a Vulkan worker killed at a deadline (not a crash for the
  move to the CPU, but a worker that hangs on purpose keeps nothing), and after a Vulkan worker that fails before
  `ready`: the service
  removes the folder before it starts another Vulkan worker, so a compromised worker's files, or a cache that made
  the driver crash, never reach the next one;
- **cleared when the Whisper model changes, and before a model outside the catalogue loads**: only workers that ran
  the same catalogue model share a cache, so a model from the person, which may be hostile (decision 4), never
  leaves programs for a catalogue model's worker, nor finds any. The service keeps the model's catalogue file name
  beside the folder, in `shader-cache/<version>.model` where no worker can write (empty after a model outside the
  catalogue). A folder whose marker names no catalogue model (missing, empty, unreadable: a model outside the
  catalogue, or a stop half way through a clear) is cleared before any Vulkan worker uses it, whatever that start
  is for. A marker that cannot be written clears the folder, and the next start clears it again. Before it sends
  another Whisper model to a Vulkan worker, it stops that worker and starts one with a cleared cache, unless that
  worker's start cleared or created the folder and has had no Whisper model yet;
- **capped on the service's side**: before it starts a Vulkan worker the service adds up the folder's size and
  entries, and clears it if it is over 64 MiB (the spike's cache for `base.en` was 2.6 MiB) or over 10,000 entries,
  or if it cannot be measured (a file it cannot read), so a worker cannot fill the disk or make the count slow
  across restarts. Within one worker's life, the size is bounded only by the disk, as for any program of the
  person's;
- **cleared, never trusted**: the service removes the folder with `std::fs::remove_dir_all`, which does not follow
  symbolic links (the worker cannot make one there anyway), and creates it anew with mode 0700. `earful/` and
  `shader-cache/` above it are made real folders too: a symbolic link or a file at either is removed, not followed,
  and replacing one at `~/.cache/earful` is logged as a warning, since the person may have put it there;
- the CPU worker has no cache and writes no file (decision 2a).

What it costs: a compromised Vulkan worker can leave compiled GPU programs that later Vulkan workers of the same
version and the same catalogue model load, until the next crash, model change or update. Those workers are confined the same way, so it gains nothing beyond
what the first one had. The owner accepted that for the 1.4 to 4.4 s.

NVIDIA's proprietary driver needs `/dev/nvidia*` and may read more; the spike records what it needs, and if it
cannot run confined the service uses a CPU build on such a machine, with a warning, rather than run unconfined.

### 9. Builds, finding them, and choosing one: no more re-exec of the service

**One download.** Both executables ship in the one Earful release tarball per architecture, as the CPU and GPU
builds already do today: `earful` and, in `libexec/`, the worker builds. The mod's installer downloads that one
tarball, checks its SHA-256 and unpacks it as today (ADR 0016); the Nix package installs the
same set. Nothing is separate for the person: they never download, install, start or update the worker on its own,
and `earful` refuses a worker that did not come with it (decision 5).

**Layouts.** The service looks for a worker build in these places, in order, relative to its own executable
(`/proc/self/exe`), never through `PATH` or a variable:

1. `libexec/` next to it: the release tarball (`earful`, `libexec/earful-transcribe`, `libexec/earful-transcribe-v3`
   on x86_64, `libexec/earful-transcribe-vulkan`);
2. `../libexec/earful/`: the Nix package (`$out/bin/earful`, `$out/libexec/earful/earful-transcribe`, and
   `earful-transcribe-vulkan` when built with Vulkan) and any FHS-style install;
3. the same folder as itself: development builds (Cargo's `target/<profile>/`) and `cargo install`.

Test builds may name a worker binary through `Options`; release builds cannot. For a test-mode service started as
its own process, that is `EARFUL_TEST_WORKER`, which only test-mode builds read.

**`cargo install`.** Installing the `earful` package alone installs no worker; `earful` then reports the missing
worker in `earful version --json` and refuses to transcribe (decision 10a). Earful's README says to install
`earful-transcribe` from the same source as well (`cargo install --path crates/earful-transcribe`, or the same
tag), which puts it next to `earful` in `~/.cargo/bin`. `cargo binstall` is not supported: it installs only the
binaries a package declares, so it could not bring `libexec/earful-transcribe*` along, Earful's crates are not
published, and there is no binstall metadata. Should that change, binstall would give a lone `earful` that reports
the missing worker, as above.

**Choosing.** Today's rule in `variant::choose`, now about the worker: `EARFUL_VARIANT`, then `backend` in the
config, then Vulkan if its worker starts with Landlock and lists a GPU, then v3 if the CPU has its features, else
the baseline. The Vulkan probe is the Vulkan worker's own start: its `ready` with a device is the probe passing,
and that worker stays as the worker. No separate probe process, and `serve` no longer execs another build of
itself.

**When the worker starts.** `serve` starts the worker before it listens, so `hello`'s `backend` is known as
today, and waits for its `ready` up to today's probe limit when the GPU may be used. A CPU-only start does not
wait: the CPU worker's `ready` comes within milliseconds, and the service listens meanwhile. The worker has no
model until the first dictation's `preload`, as today. Idle exit (ADR 0007) sends `shutdown`, then kills the worker
after the grace of decision 10.

**GPU fallback** (decided by the owner, 2026-12-26). If the Vulkan worker crashes while loading or running (a
signal, an exit or a reply that breaks decision 5's rules, after its `ready`), the service does what follows. Two
ends of a job are not crashes: a deadline that passes (decision 10), and a reply over the job's text or segment
budget (decision 5), which a model that repeats itself causes on any backend, so the CPU would not help. Both end
the dictation with `error_model`, with no retry on the CPU and no change to `backend`. The service:

- starts a CPU worker for the rest of its life and logs it; `hello`'s `backend` reports `cpu` to later connections;
- saves `backend = "cpu"` in the config, as a Save of "Run on" in the mod would, so later services start on the CPU
  too. It stays there until the person changes "Run on" (or `backend`) again; nothing switches it back by itself.
  Not when `EARFUL_VARIANT` forced the Vulkan build: the config does not decide the build then, so the service
  leaves it as it is, runs on the CPU for the rest of its life and still sends the note;
- tells the person: the next outcome it reports after the switch (the retried dictation's, decision 10, or the next
  dictation's when the crash came at a load or while idle) carries a new note, `gpu_fallback`. The mod shows it in
  the control and the popup, in plain words, with how to switch back, along the lines of "The GPU engine crashed, so
  Earful now runs on the CPU. You can switch back in Voice: settings → Run on."

The note is a new `NoteCode` value: a minor protocol change, which older clients ignore (unknown codes are skipped).
If saving the config fails, the service still runs on the CPU for its life, logs why, and still sends the note.

- **A Vulkan worker that fails before `ready`** (at start, while the driver loads) is the probe failing, not a GPU
  crash: the service uses a CPU worker for this start and logs why, as today's probe does, and changes neither the
  config nor any outcome. It does clear the shader cache (decision 8), in case the cache made the driver fail.
  Every start tries the GPU again, as today.
- **The note lives in the service's memory.** If the crash came while idle or at a load and the service exits (idle
  exit, ADR 0007) before its next outcome, the note is lost while `backend = "cpu"` stays. Accepted: such a crash
  has no dictation to cost, and "Run on" shows CPU, which the person can change.
- **The mod must not undo the switch.** Its Save sends `backend` only when the person changed "Run on" in the
  popup, and it refreshes the popup's settings when an outcome carries `gpu_fallback`, so a popup opened before the
  crash cannot write `gpu` back (task 4.8).

Not chosen: remembering the crash in the runtime folder by Earful version until a reboot. It would switch the GPU
back on without the person knowing, and hide why dictation got slower.

**Release checks.** The release's CPU-level check (the instruction scan) applies to the worker builds; the service
has no ggml. The ELF checks (glibc 2.35 symbols at most; `NEEDED` holds only `libasound.so.2` and the C library's
own, ADR 0023, plus `libvulkan.so.1` for the Vulkan worker) run on every ELF file in the folder. The smoke test runs
each worker's sandbox self-test (decision 12).

### 10. Crashes, hangs and restarts

**The service is the worker's supervisor; no process manager is needed.** The service starts the worker, watches
it, restarts it with backoff, and kills it when it hangs, all from one long-lived supervisor thread of its own
(decision 2, step 3), through the socket (end of file), the exit status and the deadlines below. The worker cannot
outlive the service (the death signal, decision 2), so nothing else (systemd, launchd, a watchdog) has to know it
exists, and ADR 0007's "no setup" still holds.

- **A crash while a job runs** (a signal, an exit, a reply that breaks decision 5's rules, a write that cannot
  complete): that job ends with `error_model` and the message "the speech engine stopped", and the session ends as
  any `error_model` does. No retry on the same build: a crash a model causes would happen again and double the
  wait. The one exception is a crash on the GPU, which falls back to the CPU (decision 9) and transcribes that
  dictation again there once, since the recording is still in the service's memory; not when the dictation was
  cancelled meanwhile. The retry's crash counts like any other. One GPU crash is enough to save `backend = "cpu"`
  and send the `gpu_fallback` note (decision 9).
- **A crash with no job** (while loading, or idle): logged; the next dictation's `preload` starts a new worker.
- **Restarts back off.** Every start is lazy (on the next `preload` or `begin`). After two crashes in a row, the
  next start waits 1 s, then 2 s, 4 s, up to 30 s; a job that finishes resets it. A dictation never waits for the
  backoff beyond its own deadline: it fails with `error_model` saying the engine keeps stopping.
- **A model that keeps crashing the engine**: a crash while a model file is loading is charged to that file; a crash
  during a job is charged to the job's Whisper model (the voice activity model is small, catalogue-fixed and loaded
  first, so its crashes come at its own load). Only real crashes (a signal or an exit) and protocol violations are
  charged; a deadline that passes is not (below), since a slow machine is not a broken file. Nor is a reply over the
  text or segment budget: a Whisper repetition loop on a good model can produce one. The service refuses that job
  like any violation (it kills the worker and ends the dictation with `error_model`, since it cannot tell a loop
  from a hostile worker), and it counts for the backoff, but it is not charged to the model file and is not a GPU
  crash (decision 9: no retry on the CPU, `backend` unchanged; `Violation::is_gpu_crash`). Three charges in a row to
  the same file identity, a retry's crash included, and the service refuses that file before it reaches a worker,
  with `error_model` asking to reinstall the model, until its identity changes. The count lives in the service's
  memory for the service's life, so an idle exit forgets it.
- **A load or a job that never answers.** A model load has its own deadline, from the file's size (a floor plus a
  time per MiB, so a large model on a slow disk and CPU still loads), since its real load time is not known in
  advance. A job's deadline starts when its model is loaded and is the audio's length times a slow real-time
  factor that grows with the model's size (a small factor for `base`, a larger one for `turbo` and the large
  models, sized for the baseline build on two threads), with a floor of 30 s. The values live in the code, tuned
  with the nightly numbers. When either passes without an answer, the worker is killed and the dictation ends with
  `error_model` and a detail of its own ("the speech engine took too long", not "stopped"). It counts for the
  restart backoff but is not charged to the model file, so three honest timeouts never ask the person to
  reinstall a good model. So a worker that hangs mid-transcription cannot hold a session in
  `transcribing` for ever, nor the dictations queued behind it.
- **A cancel or stop that is not answered.** A cancel or a `shutdown` that the worker does not answer within a
  grace period (5 s by default, longer than one encoder pass of the large models on a slow CPU) ends in `SIGKILL`.
  The next dictation pays one model load.

The deadlines run on the service's clock abstraction, so the tests drive them with the fake clock (decision 12).
The values here are defaults in the code, tuned with the nightly numbers.

Clients see no new outcome: an engine crash was a service crash before (the connection closed, `error_internal`
in the client); now it is the dictation's own `error_model`, with the other sessions and connections untouched.

### 10a. How failures reach the person

The mod renders `dictation.start`'s `error_model` error as "No speech model installed / Set up"
(`modules/herdr-voice/mod/main.js`), which would be wrong for anything this change adds. So:

- **Nothing this change adds fails `dictation.start`.** The start's `error_model` keeps its meaning: the selected
  model is not installed or fails its check. Worker problems show only as the dictation's outcome, at the end,
  which the mod renders as "Couldn't transcribe" with its detail. (Its Show opens a popup without that detail
  today: #243.)
- **The engine failed** (a crash, a hang, a malformed reply, a model refused after three crashes, a load failure):
  outcome `error_model`, the protocol's "no usable model, or inference failed", with a detail saying which.
- **The install is broken** (no worker build found, a worker of another version, a worker that refuses to run
  because seccomp or another required part is missing): outcome `error_internal`, with a detail asking to
  reinstall Earful with Voice: setup (or, when the build cannot run on this system, to run Voice: setup, whose
  install check says what is missing). These are not the model's fault, and choosing another model cannot fix them.
- **What the person reads** (the owner's decision for the release, after #243): every detail above is one plain
  sentence that names a step the person can take in the mod, such as "the speech engine stopped unexpectedly" or
  "the speech engine stopped three times in a row with this model; choose another model in Voice: settings". The
  chain of internals that led to it (the channel closed, a file's path) goes to Earful's log with the dictation's
  id; the detail does not carry it. What the worker itself said (a failed job's or load's message) goes to stderr
  only, as the worker's stderr does: a worker holds the transcript (add-service-log design 2).
- **At install.** `earful version --json` reports the worker (decision 13) and exits with an error when no worker
  build is found or its version differs. The mod's install check already runs `earful version --json` and refuses
  an install that fails it (`mod/lib/install.js`), so a broken tarball is caught at install, not at the first
  dictation (task 4.5 checks the mod's message for it).

### 11. Cancel

`cancel {job}` reaches the worker's reader thread, which sets that job's engine `CancelToken`; the engine stops at
its next encoder or decoder step, as today, and the worker replies `cancelled`. The session does not wait for that
reply: it ends `cancelled` at once, as today. The worker reads the socket on its own thread while the engine runs
on another, so a cancel never waits behind a running job. Past the grace of decision 10 the worker is killed: a
cancel can no longer be held up by a long encoder pass beyond that.

### 12. Tests

Test-first, as every change here:

- **Framing and validation** (unit, in `earful-engine-ipc` and the service's reader): every limit at and past its
  bound, unknown kinds, broken UTF-8, out-of-order replies, times outside the audio, too much text, a descriptor on
  a frame that is not `load`, two descriptors, a truncated control message; a fuzz target for the service's
  reader.
- **A test-mode worker.** `earful-transcribe` built with `test-mode` runs the test script's scripted engine instead of
  transcribe.cpp, behind the real channel and the real sandbox. It reads the script's types from `earful-script`
  (decision 1), so it does not link the service. The script can make it crash with `abort()` at a given step (start,
  load, run), hang, exit, send a malformed or oversized reply, write a flood or escape sequences to stderr, or start
  slowly. Test mode (journeys, ADR 0021) then runs through the worker too, so every journey crosses the process
  boundary. The script's `worker` holds these cues: `start_until`, a gate before `ready`, and `faults`, each with its
  step (`start`, `load`, `run`, or `shutdown` while idle), its fault (`abort`, `hang`, `exit`, `malformed_reply`,
  `oversized_reply`, `stderr_flood`, `stderr_escapes`) and an optional `unless` file that skips it once it exists, so a
  test lets the next worker through. Each writes a line to stderr when it is reached, so tests wait for that and never
  for time. The test script must be an absolute path whose folder, through `..` and links, is not the root, since the
  worker may read that folder.
- **Session tests** (service side, with the test-mode worker, on the fake clock: no timing on push,
  `nightly-performance`): a crash during transcription ends that dictation with `error_model` and the next
  dictation succeeds with a new worker; a second connection's session is untouched; a job past its deadline is
  killed and ends `error_model`; a hang during a cancel is killed after the grace; a cancel ends at once; backoff
  and the three-crash refusal; a GPU crash falls back to the CPU and retries once, not when cancelled, saves
  `backend = "cpu"` and sends the `gpu_fallback` note once; a GPU job past its deadline changes neither; a version
  mismatch and a missing worker end `error_internal`, and `dictation.start` never fails for them; the model stays
  loaded across dictations (`loads` stays 1); the worker's stderr flood is cut and its escape sequences removed.
- **Sandbox self-test.** A test-only mode of the worker confines itself and then tries each forbidden thing,
  reporting each result:
  - only descriptors 0 to 2 are open (with a non-`O_CLOEXEC` descriptor and a socket leaked into it on purpose);
  - read a file in the home folder and `connection.json` in the runtime folder; write, create, rename, truncate or
    delete a file anywhere, the models folder included;
  - open a TCP, a UDP and a Unix socket, connect to the D-Bus socket, `sendmsg` on its own channel;
  - `keyctl`; `execve` `/bin/true`; `fork`; `clone` with `CLONE_NEWUSER`; `clone3`; `io_uring_setup`;
  - `ptrace` and `kill(0, 0)`, `kill(-1, 0)` and `kill(<service pid>, 0)`; open `/proc/<service pid>/mem`
    (refused because the service is not dumpable);
  - open `/dev/tty` (refused: no controlling terminal), and `ioctl(TIOCSTI)` on descriptors 0 to 2, also with
    upper bits set in the request;
  - and the allowed things: read the model through the passed file; on a GPU machine, open a render node.

  The test asserts each against the Landlock ABI the kernel reports, and runs again with the ABI capped at 0, 1 and
  3, so the old-kernel paths are tested on CI's kernel. The release smoke test runs it on the built binaries.
  The worker's only `unsafe` code is its one block (ADR 0027), so it makes only the calls a safe API offers. The
  rest (`keyctl`, `ptrace`, `clone` with `CLONE_NEWUSER`, `io_uring_setup`, `ioctl(TIOCSTI)` with upper bits set, an
  x32 call) are checked on the compiled filter instead: the worker's unit tests run its programs over `seccomp_data`
  with a small BPF interpreter, combined as the kernel combines them.
- **Tests across packages.** `CARGO_BIN_EXE_*` exists only for a package's own binaries, and `cargo test -p earful`
  does not build another package's binary. The `just` recipes that run Earful's tests (`test`, `model-test`,
  `perf-run`, `journey-run`) build `earful-transcribe` (with `test-mode` where they need it) first; the tests find
  it in Cargo's target folder through `Options` (`EARFUL_TEST_WORKER` for a test-mode service in its own process),
  and fail with its name when it is missing.
- **Model tests** (`just model-test`): the existing suite, through the worker. Same words, the same no-speech
  baseline, CPU and (by hand, release-blocking as today) the two-GPU machine.
- **The crash journey**: the person dictates, the scripted worker aborts while transcribing, the mic shows the
  failed dictation's message, and the next dictation inserts its text. Its storyboard is compared with the board
  if one exists (AGENTS.md).

### 13. Seeing the sandbox

`earful version --json` gains `worker`: for each worker build found, its version, the CPU features it was built for
(its `ready`'s `cpu_features`, the switches its ggml was built with),
and, for the CPU build the service would choose, the sandbox it gets on this kernel: the Landlock ABI (or none),
seccomp, and whether models outside the catalogue could load (decision 4). `version` does not start the service: it runs
that CPU worker in a report-only mode (`--report`, after `--models`), which confines itself, prints its report (the
`ready` it would send, as one line on stdout) and exits, in milliseconds, without loading a driver or a model. The
report-only mode exits before it reads its stdin, so it can never serve a job. The other builds report the same way,
each confined as it would be (the Vulkan build with a temporary shader cache folder, so a running service's is not
touched); the Vulkan build reports `unavailable`, with why, when it cannot start (no Vulkan loader, no GPU). The shape:
`worker: {pinned, chosen_cpu, builds: {cpu|v3|vulkan: {file, version, cpu_features, devices, sandbox} or {file, unavailable}}}`, by the
names `EARFUL_VARIANT` uses; a broken install fails with `broken_install` and keeps `version` and `protocol` beside
the error. The service links no engine, so `version --json` has no `cpu_features` of its own: they are each build's. Whether the GPU worker runs confined on this machine is a `serve`
log line, since only starting the driver shows it. When no worker build is found, or one reports another version,
`version --json` says so and exits with an error (decision 10a).

Not in the protocol: no client needs it to work, and the protocol stays unchanged; a field in `hello` can follow
if a UI wants to show it.

### 14. Performance budget

Measured with the existing tooling (`just perf-run`, `metrics.json`, the nightly history), never by push-blocking
tests. New metrics:

| Metric | What | Budget |
|---|---|---|
| `worker_start_ms.cpu` | spawn to `ready`, confined, no model | at most 100 ms |
| `worker_start_ms.vulkan` | the same on a GPU machine | trend; no slower than today's probe plus 100 ms |
| `worker_restart_ms` | a crash to the next worker's `loaded` (tiny) | trend |
| `ipc_ms.5min` | sending 5 minutes of audio and getting the reply, scripted engine | at most 50 ms |
| `stop_to_text_ms.base.vulkan.cold` | the first dictation of a new Vulkan worker | trend; decides the shader cache (decision 8) |

Existing metrics that must not get worse beyond the nightly tolerance, compared with the nights before the
worker: `stop_to_text_ms.{tiny,base}`, `stop_to_text_ms.base.vulkan`, `model_load_ms.{tiny,base}`,
`rtf.{tiny,base}`, `cancel_ms.transcribing` and `service_start_ms`. `rss_peak_mib` becomes the service's peak plus
the worker's, and may grow by at most 30 MiB (a second process's runtime). `binary_bytes` covers the whole release
folder. The model stays warm across dictations, which a functional test checks through the `stats` counters, not a
timer. The worker pull request records a by-hand run on agentbox before and after (0.1.0's by-hand perf run is the
model).

### 15. The records: ADR 0024 supersedes ADR 0007, ADR 0025 supersedes ADR 0008

- **ADR 0024** (the process model). ADR 0007 says Earful runs as "at most one process per user". A worker is a
  second process, so the record changes; ADR 0024 restates 0007's rules for the service word for word and adds the
  worker, as ADR 0023 restated ADR 0017.
- **ADR 0025** (the binaries). ADR 0008 says Earful is "one binary, `earful`" that is both CLI and service, and
  names whisper.cpp and llama.cpp bindings linked into it. With the engine in its own package, that no longer
  holds; ADR 0025 restates 0008 with `earful` still the one program people install and run, the service and the CLI,
  and engine workers as separate executables it starts, shipped and versioned with it.
- **ADR 0027** (the worker's one `unsafe` call, decided by the owner 2026-12-27). ADR 0005 says Rust code outside
  the model and audio bindings MUST be `#![forbid(unsafe_code)]`; the worker is not a binding, and closing
  inherited descriptors with `close_range` takes one `unsafe` call (decision 2). Accepted records are not rewritten
  (ADR 0000), so ADR 0027 overrides that one rule of ADR 0005 for the worker's package alone, with a narrower scope,
  and ADR 0005 stays as it is. It is Proposed until the owner accepts it (task 0.3).

The details here (messages, limits, the system call list, the rules per path, the values) stay in this design and
the spec, not in the records (ADR 0000). ADR 0022's "SHOULD move into a worker process" becomes a MUST in ADR 0024;
that strengthens it and contradicts nothing, so 0022 stays as it is.

**Where the records are.** Both are in `docs/adrs/`
(`0024-service-with-sandboxed-engine-worker.md`, `0025-rust-program-with-engine-workers.md`), Accepted by the owner
on 2026-12-26, and ADR 0007's and 0008's status lines name them (tasks 0.1, 0.2). ADR 0027 is in
`docs/adrs/0027-one-unsafe-call-in-engine-worker.md`, Proposed until the owner accepts it (task 0.3).

### 16. What this changes in other pending changes

Three pending changes have requirements that this change contradicts. Their specs are not archived yet, so this
change carries `MODIFIED` deltas for them, and it is archived after them (task 9.1):

- `add-voice-dictation`, `earful/earful-service`, "Started on demand, one per user": one *service* process per
  user, plus the engine workers it starts.
- `add-backend-setting`, `earful/backend-choice`, "The setting picks the build at start": the setting picks a
  worker build, and the service does not exec another build of itself.
- `add-backend-setting`, `earful/backend-choice`, "The setting holds in every build": "build" now means the
  installation, and the Nix package can have a Vulkan worker, so the rule is stated by whether a Vulkan worker
  build is present.
- `switch-to-transcribe-cpp`, `repo/speech-engine-build`, "The release proves each variant's CPU level": the
  variants are the worker builds, and `earful version --json` reports each one's CPU features.
- `add-voice-dictation`, `herdr-voice/herdr-app-ui`: an `ADDED` requirement for the `gpu_fallback` note. It adds
  to a capability that exists only in that change, so it too waits for that change's archive.

### 17. macOS and Windows later

The split carries over unchanged: a service that links no engine, a worker executable per engine build, the framed
job protocol on a local channel, models handed over as open files, replies treated as untrusted, the supervisor in
the service, crash to one dictation. What is per OS is only the confinement layer, and who applies it:

| OS | Confinement (a later change for each) |
|---|---|
| Linux | Landlock and seccomp, no-new-privileges, not dumpable (this change) |
| macOS | a Seatbelt sandbox profile applied by the worker as it starts (`sandbox_init`), or the App Sandbox if Earful is signed as an app: no network, reads only the models folder, the Metal device. `sandbox_init` is a C call, so that change needs a maintained crate for it (ADR 0005 allows no `unsafe` of Earful's own outside the model and audio bindings, and ADR 0027 only the one `close_range` call). No death signal: the worker exits on end of file on its channel, and the supervisor watches it with kqueue `NOTE_EXIT` |
| Windows | an AppContainer or a restricted token, applied by the service when it creates the worker (`CreateProcess`), not by the worker itself, in a job object that kills the worker with the service and forbids child processes |

What this change keeps neutral so that holds:

- the IPC crate is plain Rust over a byte stream (a Unix socket pair now; a socket pair on macOS, a named pipe or
  an inherited handle pair on Windows), with descriptor passing behind one small function per OS (`SCM_RIGHTS` on
  Unix, `DuplicateHandle` on Windows);
- the `ready` message reports the sandbox as a list of what is confined, not as Landlock ABI numbers alone, so
  another OS fills in its own;
- the rule of decision 4 is stated per capability (file reads confined, network denied, writes denied), not per
  Linux mechanism, so "models outside the catalogue need file confinement" applies on every OS;
- the supervisor's kill and death handling sit behind one trait, since a job object replaces the death signal on
  Windows and end of file plus `NOTE_EXIT` replaces it on macOS;
- confinement sits behind one interface with a parent-side and a worker-side half: on Linux and macOS the worker
  confines itself, on Windows the service confines the worker when it creates it;
- until an OS has its confinement, the worker runs there as a plain process (crash isolation only), and such models
  are not loaded there (ADR 0024).

## Risks / Trade-offs

- **GPU drivers vary.** What the drivers need under Landlock is known only for the machines the spike runs on
  (Mesa on Intel, NVK, and AMD if one is at hand). A driver that needs more, or that starts threads before
  Landlock, falls back to the CPU worker with a warning, which is slower but never unconfined. The spike's findings
  go into this design before the worker lands.
- **A deny list can miss a call.** It blocks what is known to escape or reach data, each of its claims rests on a
  short list, the list is reviewed with each engine and kernel update, the nightly `SECCOMP_RET_LOG` run shows what
  the engine really calls, and Landlock is the second wall where the kernel has it.
- **Without Landlock, the CPU worker can read the person's files.** Its only way out is the transcript, which the
  service types into a pane and a coding agent may send on; the tight text-per-second limit (decision 5) bounds it,
  but a key or a token fits. It has no other channel (no sockets, no programs, no signals), cannot change any file
  (the write filter), and cannot reach the service (not dumpable). Reaching this needs an engine bug reachable from
  audio, or a catalogue model that passes its SHA-256 check. Catalogue models
  only (decision 4); the Vulkan worker is not used.
- **Read access to system folders for the GPU worker** is wider than the CPU worker's rules. On an FHS system it
  exposes nothing of the person's; on NixOS it includes the whole `/nix/store`, which can hold files a person's
  configuration generated (decision 4), until the rule narrows to the driver's closure.
- **The GPU worker's shader cache** outlives the worker: a compromised one can leave compiled GPU programs for the
  next workers of the same version, until a crash or an update clears it (decision 8).
- **The release grows a little** (a fourth binary) but loses two copies of the service; net smaller, measured by
  `binary_bytes`.
- **A crash during a cancel's grace or past a deadline kills the warm model**; the next dictation reloads it.
- **Two processes to keep in step**: one release folder, one version check (decision 5), caught at install
  (decision 10a).
- **Development friction**: tests that run the engine need the worker built; the `just` recipes build it first, and
  the error names the missing file.
- **A non-dumpable service** cannot be inspected through `/proc` by the person's own tools (a debugger needs
  root). Debug and test-mode builds stay dumpable for development tooling and the tests (decision 2b).

## Open Questions

Decided by the owner on 2026-12-25:

- **The outcome codes** (was question 2): `error_model` for engine failures; `error_internal` for a broken install
  (missing or mismatched worker, missing seccomp); none of them through `dictation.start`'s error (decision 10a).
- **The CPU retry after a GPU crash** (was question 3): kept, once per dictation; a retry's crash counts toward the
  model's streak; no retry for a cancelled dictation (decision 10).
- **The GPU shader cache** (was question 5): none, to be confirmed by the spike's measurement. Replaced on
  2026-12-26 after the spike (below).
- **The job protocol**: it MUST be able to carry chunked and streaming transcription without a new interface
  (decision 6; ADR 0024).

Decided by the owner on 2026-12-26:

- **A separate executable in its own package, not a subcommand** (was question 4): yes. Why: a Cargo package's native
  link settings apply to every binary in it (ADR 0022), so only a package of its own keeps ggml and transcribe.cpp
  out of the process that holds the token, the keyring and the sinks; the CPU and GPU builds shrink to the worker; a
  GPU crash falls back to the CPU without restarting the service. What it costs the person: nothing. Both executables
  ship in the one Earful tarball (`earful` and `libexec/earful-transcribe*`), the mod's installer downloads, checks
  and unpacks that one tarball as today, and nobody ever runs or installs the worker on its own (decision 9). ADR
  0025 records the change to ADR 0008 (decisions 1, 15).
- **No fail-closed for catalogue models on kernels without Landlock** (was question 1): catalogue models run there,
  with the warning of decision 4; models from the person, outside the catalogue, are refused there. Why: without
  Landlock, the CPU worker still has no network, no way to start programs or signal other processes, no file it can
  write or change (the write filter) and no way into the service (not dumpable), so a hostile model could read the
  person's files but get them out only through the transcript, bounded by the tight text-per-second limit, and keep
  nothing; and catalogue models are hash-checked `.bin` files whose loaders the audit found hardened. Failing closed
  would stop dictation on such machines for little gain. Without the write filter and the non-dumpable service the
  answer would be yes (decisions 2a, 2b, 4).

- **After a GPU crash** (was question 1, remembering it in the runtime folder): no runtime-folder memory. One GPU
  crash retries that dictation on the CPU, saves `backend = "cpu"` and tells the person what happened and how to
  switch back (the `gpu_fallback` note); it stays on the CPU until the person changes "Run on". A deadline that
  passes is not a crash (decision 9).

- **The shader cache, after the spike** (decision 4a measured 1.4 s on the Intel GPU and 4.4 s on NVK without
  one): a cache folder of Earful's own per version, cleared on every version change and after any GPU crash
  (decision 8).
- **Closing inherited descriptors** (step 2, decided 2026-12-27): one `close_range(3, u32::MAX, 0)` call through
  `libc`, in one function with the worker's only `unsafe` block, not the `nix` crate, which is withdrawn with its
  audit. The worker's package is `#![deny(unsafe_code)]` instead of `forbid`, by ADR 0027; `suppress-check` keeps
  it to that one block (decision 2).

No open questions are left for the owner but one: accepting ADR 0027.

Left to the spike (task 1.2): NVIDIA's proprietary driver, AMD and an FHS distribution, where one is at hand.
