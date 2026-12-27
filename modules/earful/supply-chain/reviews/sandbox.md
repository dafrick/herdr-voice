# Review: sandbox (landlock, seccompiler, enumflags2, enumflags2_derive)

- **Covers:** landlock 0.4.8, seccompiler 0.5.0, and landlock's two dependencies that nothing in Earful had vetted: enumflags2 0.7.12 and enumflags2_derive 0.7.12. Their other dependencies (libc 0.2.191, thiserror 2.0.21, proc-macro2, quote, syn, unicode-ident) are already covered.
- **For:** the engine worker of `isolate-speech-engine` (task 1.1; design 2, 2a, 4), which confines itself with Landlock and a seccomp filter before it reads a model or any audio. Both crates are critical dependencies (ADR 0005) and are used in the worker's package only.
- **Records:** `audits.toml`: `audits.landlock` 0.4.8, `audits.seccompiler` 0.5.0, `audits.enumflags2` 0.7.12 and `audits.enumflags2_derive` 0.7.12, all `safe-to-deploy`, approved by @dafrick on 2026-12-27.
- **Report:** an AI agent's audit, dated 2026-12-27. It is not a person's attestation; the decision at the end records the owner's approval.
- **Re-review by:** 2027-06-27 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).
- **Withheld:** one seccompiler finding that is not yet reported upstream is summarised without its details (F-S5).

Snapshot date for every figure: 2026-12-27. **[fact]** marks something I checked in source, an API or a registry. **[judgement]** marks my assessment. File and line references are to the published crate files.

## 1. Summary

- **Versions.** landlock 0.4.8 (2026-11-20) and seccompiler 0.5.0 (2025-03-07) are the newest releases on crates.io, and the versions the design's spike used. There is no newer patch release of either, so these are the versions to pin (`=0.4.8`, `=0.5.0`).
- **Packaging.** **[fact]** Each tarball matches its `Cargo.lock` SHA-256 and is byte-identical to the upstream tag named in `.cargo_vcs_info.json` (landlock `v0.4.8` a05c417, seccompiler `v0.5.0` c3cf77d, enumflags2 `v0.7.12` 332c37f), apart from the files cargo writes (`Cargo.toml`, `Cargo.lock`, `.cargo_vcs_info.json`).
- **Code.** All four crates are small, plain Rust: no build script, no native code, no network, file, process or environment access outside tests. The unsafe code is a handful of direct system calls and bit-pattern conversions, each sound in the paths the worker uses.
- **What the owner should know:**
  - **seccompiler's architecture check lets x32 calls through** (F-S1). It kills calls from another architecture, but on x86_64 an x32 call carries the same architecture value and is told apart only by bit 30 of the call number, which seccompiler never checks. With a deny list, every rule can be skipped this way on kernels that run x32 code. Known upstream (rust-vmm#93, open). The worker must add its own check; that is condition S1.
  - **landlock's `Erratum::current()` is unsound** on kernels that report an erratum 0.4.8 does not know, which includes agentbox's (F-L1). Known upstream (#151), fix not released (#153). The worker has no reason to call it; condition L1 makes sure it never does.
  - **seccompiler's old repository is archived**; the crate now lives in the `rust-vmm/rust-vmm` monorepo, which is active, but 0.5.0 is still the latest release.
- **Recommendation:**
  - landlock 0.4.8: **approve with conditions** (L1 to L3).
  - seccompiler 0.5.0: **approve with conditions** (S1 to S4).
  - enumflags2 and enumflags2_derive 0.7.12: **approve**.

## 2. How Earful will use them

**[fact]** From `openspec/changes/isolate-speech-engine/design.md` (decisions 2, 2a, 4 and 4a); no Earful code uses them yet.

- **Where:** only in `crates/earful-transcribe` (the worker), Linux only, x86_64 and aarch64 glibc. The service does not link them.
- **Landlock (step 6):** a ruleset built with `Ruleset::default()`, `handle_access(AccessFs::from_all(abi))`, network rules from ABI 4 and scopes from ABI 6, `PathBeneath` rules for the models folder (CPU build) or the Vulkan list of decision 4, then `restrict_self()`, while the worker has one thread. Best-effort by kernel; the worker reports what it got. A test-only switch caps the ABI.
- **seccomp (step 8):** filters built with `SeccompFilter::new(rules, mismatch_action, match_action, arch)`, compiled to `BpfProgram` and installed with `apply_filter_all_threads` (`SECCOMP_FILTER_FLAG_TSYNC`). A deny list (`mismatch_action = Allow`, `match_action = Errno(EPERM)`), with argument conditions on `clone`, `kill`, `tgkill`, `prlimit64`, the scheduling calls, `ioctl`, `prctl` and, for the CPU build, `open`/`openat`; a second filter returns `ENOSYS` for `clone3` and `openat2` and is installed first.
- **Input:** none from outside the machine. Both crates only turn the worker's own constants into system-call arguments. Paths come from the worker's own rules (some from `XDG_*` variables the service passes).
- **Features:** landlock has none; seccompiler's `json` feature (serde, serde_json, the syscall tables) stays off. enumflags2's `serde` and `std` stay off.

## 3. Governance

| Signal (2026-12-27) | landlock | seccompiler | enumflags2, enumflags2_derive |
|---|---|---|---|
| Repository | `landlock-lsm/rust-landlock`, the Landlock project's own crate | `rust-vmm/seccompiler` **archived**; code now in `rust-vmm/rust-vmm/seccompiler` (from Firecracker, Amazon) | `meithecatte/enumflags2` (personal) |
| crates.io owners | l0kod (Mickaël Salaün, the Landlock kernel maintainer) | andreeaflorescu, petreeftime, alindima, team `rust-vmm:gatekeepers` | meithecatte |
| Who publishes | l0kod, every release; no trusted publishing | alindima for 0.5.0 (also 0.4, 0.2, 0.1); no trusted publishing | meithecatte; no trusted publishing |
| Activity | releases 0.4.3 to 0.4.8 in 2026; 223 of the commits are l0kod's | monorepo commits to `seccompiler/` up to 2026-12-17; no release since 0.5.0 | last commits 2026-08 (dependency updates); "finished" code |
| Bus factor | about 1 (other contributors: bjorn3, eslerm, a few drive-by) | an organisation; CODEOWNERS `/seccompiler/ @alindima` | 1 (earlier: MaikKlein) |
| Security policy | **none** in the repository (Scorecard Security-Policy 0); the kernel's security process stands behind Landlock itself | rust-vmm `community/SECURITY.md` (Scorecard Security-Policy 10) | none |
| Advisories | RustSec: none; GHSA: 0. Open soundness issue #151 (F-L1), answered with a fix PR within 17 days | RustSec: none; GHSA: 0. x32 issue rust-vmm#93 open since 2026-08 (moved from the old repo) | RUSTSEC-2023-0035 (`make_bitflags!` unsound), fixed in 0.7.7 |
| Scorecard | **5.5** (2026-11-23; Maintained 10, Code-Review 2) | **5.1** for the archived repo (2026-11-30; Maintained 0 because it is archived); none for the monorepo | none published |
| Downloads (all time / 90 days) | 27.1M / 10.2M | 43.8M / 22.3M | 180.7M / 66.2M |
| Reverse dependencies | 248 | 156 | 239 (enumflags2_derive: 4) |
| Imported audits | none | Google: 0.3.0 `ub-risk-1` (not `safe-to-deploy`) | Google: 0.7.7 `safe-to-run`, 0.7.8 `ub-risk-1`; nothing at 0.7.12 or at `safe-to-deploy` |
| Newer versions | none released; master has the #151 fix pending | none released; monorepo main has unreleased changes (syscall tables for 6.18, `json` feature cleanup) | none |

**Notes**

- **[fact]** landlock is written by the Landlock kernel maintainer and tracks the kernel's ABI closely (ABI 10 support by 2026-10). It tests every ABI against real kernels in CI (`.github/workflows/rust.yml`).
- **[fact]** The seccompiler repository's archival is a move, not an abandonment: its issues were moved to the monorepo in August 2026, which has commits to `seccompiler/` in December 2026. Its "Maintained 0" Scorecard reflects the archived repository.
- **[judgement]** The weakest governance is the same in all three: one person publishes each crate by hand, with no signed tags and no trusted publishing. A hijacked crates.io account for l0kod, alindima or meithecatte is the most likely supply-chain incident; the exact pins and cargo-vet catch a new version, not a re-pointed tag.

## 4. Code review

### Scope and depth

| Code | Depth |
|---|---|
| landlock `src/` (7.3k lines, about half of them tests): `lib.rs`, `access.rs`, `compat.rs`, `errata.rs`, `errors.rs`, `flags.rs`, `fs.rs`, `net.rs`, `prctl.rs`, `restrict_self.rs`, `ruleset.rs`, `scope.rs`, `uapi/` | **Read in full**, every unsafe site, and the test modules read for anything that runs outside `cfg(test)` |
| landlock `examples/sandboxer.rs`, `.github/`, `bindgen.sh` | Read; not built as a dependency (`autoexamples = false`; workflows and scripts never run) |
| seccompiler `src/lib.rs`, `src/backend/*` (1.9k lines) | **Read in full**; the BPF each comparison, rule and syscall chain emits traced by hand |
| seccompiler `src/frontend/json.rs`, `src/syscall_table/*` | Read for unsafe and I/O only; compiled only with the `json` feature, which stays off |
| seccompiler `tests/`, `tools/`, `.buildkite/`, `.cargo/config` | Read; never built or run as a dependency |
| enumflags2 `src/` (1.6k lines) and enumflags2_derive `src/lib.rs` (355 lines) | **Read in full** |

No build script in any of the four (`build = false` in each `Cargo.toml`). The only proc macro is enumflags2_derive.

### landlock 0.4.8

**Unsafe [fact].** 48 lines contain `unsafe`, 20 of them in bindgen's layout tests and others in tests and comments; these are all the sites outside tests:

- **The system calls** (`uapi/mod.rs:77-90`): `landlock_create_ruleset`, `landlock_add_rule` and `landlock_restrict_self` through `libc::syscall` with libc's `SYS_landlock_*` numbers (444 to 446 on both of Earful's targets).
  - `ruleset.rs:438-449`: `create_ruleset(&attr, size_of_val(&attr), 0)` with a stack `landlock_ruleset_attr` of 48 bytes (`uapi/landlock_x86_64.rs:37-44`, layout test `:45-90`). The kernel copies it with `copy_struct_from_user`, which accepts a struct larger than it knows only when the extra bytes are zero. They are: `access.rs:92-103` masks every field to what the running ABI has, and the three `quiet_*` fields are zero below ABI 10. A fresh descriptor (`fd >= 0`) becomes an `OwnedFd` (`:449`); the kernel opens it `O_CLOEXEC`.
  - `ruleset.rs:1132-1145`: `add_rule` passes a pointer to the rule's own attribute struct (`fs.rs:488-492`, `net.rs:189-193`), filled just before the call and borrowed for it. `landlock_path_beneath_attr` is `repr(C, packed)` at 12 bytes, as in the kernel header.
  - `ruleset.rs:1361-1363`: `restrict_self(fd, flags)`; the ruleset descriptor is dropped when `restrict_self` returns, so it does not stay open in the worker.
  - `restrict_self.rs:319`: `restrict_self(-1, flags)` for flags without a ruleset (`RestrictSelf::apply`); the worker does not need it.
  - `compat.rs:205-211` and `errata.rs:62-64`: the version and errata queries with a null attribute and size 0, as the kernel documents.
- **prctl** (`prctl.rs:14`, `:23`): `PR_SET_NO_NEW_PRIVS` and `PR_GET_NO_NEW_PRIVS`, integer arguments only.
- **PathFd** (`fs.rs:663-693`): `libc::open(path, O_PATH | O_CLOEXEC)` on a NUL-terminated `CString` (a path with an inner NUL is an error), retried on `EINTR`, then `OwnedFd::from_raw_fd` on the fresh descriptor. It follows symbolic links (no `O_NOFOLLOW`), which is what a rule on `/run/opengl-driver` needs.
- **fstat** (`fs.rs:226-237`): `libc::fstat` into a zeroed `libc::stat`. `mem::zeroed()` is also used for the two attribute structs (`fs.rs:274`, `net.rs:174`); all three are plain integer structs, for which all-zero is valid.
- **BitFlags from raw bits:**
  - `access.rs:178-183` (`full_negation`) builds a `BitFlags` with bits outside the enum. Its results are only ANDed with a valid set (`:221`, valid) or stored in `AccessError::Unknown` (`:209`), which is reached only when the caller has already forged a set with `from_bits_unchecked`. Sound for safe callers.
  - `errata.rs:66-68`: see F-L1.

**What it touches [fact].** Only the three Landlock calls, `prctl`, `open(O_PATH)` and `fstat`. No other file, network, process or environment access outside `cfg(test)`: `/proc/version`, `LANDLOCK_CRATE_TEST_ABI` and `fork` appear only in tests (`compat.rs:229-345`, `errata.rs:112-252`, `lib.rs:154-908`).

**Behaviour that matters for the worker [fact].**

- **Best effort is the default** (`compat.rs:704-723`). On a kernel without Landlock, or with less than asked for, `restrict_self()` still returns `Ok`, with `RestrictionStatus { ruleset: NotEnforced | PartiallyEnforced, landlock: LandlockStatus, no_new_privs }` (`ruleset.rs:1329-1385`). Only this status, not `Ok`, says what was enforced.
- **`restrict_self()` sets no-new-privileges itself** unless told not to (`ruleset.rs:1313`, `:1334-1338`); design step 4 does it first anyway.
- **An empty access set is an error even in best-effort mode** (`access.rs:200-203`); `AccessNet::from_all(abi)` is empty below ABI 4 and `Scope::from_all(abi)` below ABI 6 (`net.rs:79-87`, `scope.rs:50-58`). That is the spike's finding, and why the worker asks for those only from the ABI that has them.
- **`path_beneath_rules()` silently drops a path it cannot open, and ignores a failed `fstat`** (`fs.rs:761-782`). Fine for optional rows; wrong for a rule the worker needs.
- **A rule on a file, not a folder, drops the folder-only rights** (`fs.rs:328-352`); `is_file` counts every non-directory as a file, so a character device such as `/dev/dri/renderD128` keeps `IoctlDev`.
- **ABI 8 adds `all_threads()`** (`flags.rs:160-176`, `LANDLOCK_RESTRICT_SELF_TSYNC`), which restricts every thread of the process at once. On such kernels the worker would not need to be single-threaded at step 6.

### seccompiler 0.5.0

**Unsafe [fact].** Two blocks outside tests, both in `apply_filter_with_flags` (`lib.rs:336-377`):

- `prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)` (`:344`).
- `syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, flags, &sock_fprog)` (`:358-365`), where `sock_fprog` (`:214-218`) is `repr(C)` `{ c_ushort, *const sock_filter }` and `sock_filter` (`backend/bpf.rs:137`) is `repr(C)` `{ u16, u8, u8, u32 }`, both as in `linux/filter.h`. The program is a borrowed slice that outlives the call; the kernel copies it. A TSYNC failure (return value > 0, the failing thread's id) becomes `Error::ThreadSync` (`:372`).

`lib.rs:4` (`#![cfg(target_endian = "little")]`) makes the crate empty on big-endian targets; Earful's targets are little-endian.

**The BPF it emits [fact].** I traced every generator by hand:

- **Prologue** (`backend/bpf.rs:73-80`): load `arch`, kill the process (`SECCOMP_RET_KILL_PROCESS`) unless it equals the target's `AUDIT_ARCH_*`, then load `nr`.
- **Syscall chain** (`backend/filter.rs:121-170`): `JEQ nr` to enter, the rules, then `RET mismatch_action`. A syscall with an empty rule list returns `match_action` unconditionally. After all chains, `RET mismatch_action` (`:214`). The `BTreeMap` (`:14`) orders chains by number.
- **Rule** (`backend/rule.rs:104-143`): two leading jumps (enter, leave), the conditions (all must hold), `RET match_action`. When a rule's conditions would need a conditional jump past 255 instructions, three unconditional `JA` helpers are inserted (`:69-101`); I checked that the enter, fail and leave paths still land on the next condition, the next rule and the next syscall chain.
- **Conditions** (`backend/condition.rs:93-266`): `Eq`, `Ne`, `Gt`, `Ge`, `Lt`, `Le` and `MaskedEq`, each with the jump offsets right for both the 32-bit (`Dword`: low half only) and 64-bit (`Qword`: high half, then low half) forms. The comparisons are unsigned, as BPF's are.
- **Size:** compiling refuses 4,096 or more instructions (`filter.rs:221`), one below the kernel's limit.
- **Actions** (`backend/mod.rs:179-189`): `Errno(x)` and `Trace(x)` keep only the 16 data bits.

**What it touches [fact].** Only `prctl` and `seccomp`. Without `json` nothing reads a file, the environment or the network; the syscall tables are not compiled. The `json` frontend (off) parses JSON with serde and has no unsafe.

### enumflags2 0.7.12 and enumflags2_derive 0.7.12

**[fact]** `BitFlags<T>` is a `repr(transparent)` integer with the invariant that every set bit is a variant of `T` (`lib.rs:534-542`). The unsafe code relies on that invariant and keeps it:

- `from_bits_unchecked` (`lib.rs:718`, `const_api.rs:54`) is `unsafe` and documented with the invariant; the crate's own calls pass values masked with `ALL_BITS` (`from_bits_truncate`, `:682`; `Not`, `:1023`), built from variants (`from_flag`, `:730`; `make_bitflags!`, `:563-590`), or combined from two valid sets (`BitOr`, `BitAnd`, `BitXor`, `:950-981`).
- `iter()` (`iter.rs:60-66`) and `exactly_one()` (`lib.rs:815`) `transmute_copy` a single set bit into `T`, which is valid by the invariant.
- `make_bitflags!` type-checks each name as a variant (`let flag: $enum = $enum::$variant`), which is the fix for RUSTSEC-2023-0035.
- The `Debug` impl iterates the flags (`formatting.rs:4-35`), which matters for F-L1.

**[fact]** enumflags2_derive (`src/lib.rs`) only transforms tokens. It rejects variants with data, generic enums, missing or signed or `usize` reprs, checks that each literal value has exactly one bit set and is in range (`:211-228`), and for values it cannot fold (landlock's `uapi::… as u64`) emits a compile-time assertion that the value is a power of two (`:230-240`). Only then does it write `unsafe impl RawBitFlags` (`:334-351`), whose `ALL_BITS` is the OR of the variants. Duplicate discriminants are a compile error in Rust. No file, network, process or environment access.

### Findings

| # | Finding | Where | Severity | Reached by Earful? |
|---|---|---|---|---|
| F-S1 | **x32 calls get past the architecture check.** The prologue kills a call whose `arch` is not `AUDIT_ARCH_X86_64`, which catches 32-bit `int 0x80` calls (`AUDIT_ARCH_I386`), but x32 calls carry `AUDIT_ARCH_X86_64` and differ only by `__X32_SYSCALL_BIT` (0x40000000) in `nr`. No chain matches such a number, so they fall through to `mismatch_action`, which is `Allow` in a deny list: `socket`, `execve`, `ptrace` and the rest can be called as x32 calls. Upstream: rust-vmm#93 (open), #182 (closed as a duplicate). libseccomp filters the bit explicitly. | `backend/bpf.rs:73-80`, `filter.rs:121-170` | **High for a deny list**, on kernels built with `CONFIG_X86_X32_ABI` and x32 not disabled at boot | **Yes, unless the worker adds a check.** agentbox's kernel does not build x32 (checked: an x32 `getpid` returns `ENOSYS`); Debian's kernels, as far as I know, build it but disable it by default (not checked here); other distributions not checked. Design 2a's line "a call with another architecture's numbers (32-bit calls on x86_64) kills the process" holds for i386 only. aarch64 has no such mode. Condition S1. |
| F-S2 | **`Qword` comparisons on `int` arguments can be bypassed.** For an argument the kernel reads as 32 bits (`pid_t`, `int` flags, `ioctl`'s request), the upper half of the register is not defined, so a `Qword` `Eq` deny rule can be skipped by setting upper bits; the design already uses `Dword` for `ioctl`. Upstream: rust-vmm#94 (documentation). | `backend/condition.rs:93-266` | Medium (a usage trap, not a bug) | Depends on the worker's rules. Condition S2. |
| F-S3 | **Rules for a repeated syscall overwrite each other** if the map is built with `collect()` from a list that names a syscall twice (rust-vmm#98, open). | `filter.rs:14`, `:85-101` | Low (a usage trap) | Depends on the worker's code. Condition S3. |
| F-S4 | **One action per filter.** A `SeccompFilter` has a single `match_action`, so `EPERM`, `ENOSYS` and kill need separate filters. When several filters match a call, the kernel takes the strictest action (kill before errno), and between two errno results the most recently installed filter's. | `filter.rs:11-21` | Info | Yes; design 4a already orders the filters. |
| F-S5 | seccompiler: robustness of `apply_filter` for hand-built programs far beyond the kernel's size limit; not reachable through `SeccompFilter`, which caps programs at 4,095 instructions; details withheld until reported upstream. | `lib.rs` | Low | No, if every program the worker installs comes from `SeccompFilter` or stays small (condition S1's check does). |
| F-L1 | **`Erratum::current()` is unsound.** It keeps errata bits the kernel reports that 0.4.8 has no variant for (`from_bits_unchecked`), so iterating or `Debug`-printing the result transmutes an invalid enum value: undefined behaviour (a crash in release builds in the reporter's test). agentbox's kernel reports errata mask 15, whose bit 3 (erratum 4, whiteout creation) 0.4.8 does not know. Upstream: #151 (open), fix PR #153 (open, not released). | `errata.rs:61-72` | Medium in the crate | **No**, unless the worker calls it. Condition L1. |
| F-L2 | **Best effort hides missing confinement.** `restrict_self()` returns `Ok` when nothing or only part is enforced; only `RestrictionStatus` says so. | `ruleset.rs:1329-1385` | Info (by design) | Yes; the worker reports from the status (condition L2). |
| F-L3 | **`path_beneath_rules()` drops paths it cannot open without an error.** | `fs.rs:761-782` | Info (by design) | Only if the worker uses it for a required rule (condition L3). |

**For the design [fact].** agentbox's kernel (6.18.63) reports Landlock **ABI 7**, not ABI 6 as design 4a says (landlock maps 6.15 and later to ABI 7: `compat.rs:73-75`). Nothing in the design depends on the difference.

## 5. Risk assessment

**Likelihood: low.**

- **[judgement]** No data from outside the machine reaches either crate; their input is the worker's own constants and a few paths. A bug in them cannot be triggered by a hostile model or audio; it can only make the sandbox weaker than intended, or fail to start.
- The realistic failure modes are a filter or ruleset that does less than the design says (F-S1, F-S2, F-S3, F-L2, F-L3), and a supply-chain compromise of a single-publisher release.

**Impact.**

- **If the sandbox is weaker than intended: high.** The worker is the one place where a hostile model file meets native code. With F-S1 open on an x32 kernel, code running in the worker could open sockets and start programs, which is what decision 2a exists to stop. The other findings are of the same kind but smaller.
- **If a release were compromised: high**, but bounded: these crates run in the worker only, before any model or audio arrives, and the worker holds no token, keyring or sink. A malicious version could skip the confinement silently, which the worker's sandbox self-test (design 12) would catch only for what it checks.

**Overall: Medium before the conditions, Low after them.** The code is careful and small: few unsafe lines, each a direct system call with checked arguments, and a BPF generator whose arithmetic I could check by hand. What remains is governance (one publisher each, no signed releases) and the known upstream gaps that the worker must cover itself.

## 6. Recommendation

### landlock 0.4.8: approve with conditions

Top reasons:

1. Written and maintained by the Landlock kernel maintainer, released often, tested against every ABI in CI; the design's spike ran it on agentbox at the kernel's ABI and capped at 1, 3, 4 and 5.
2. The unsafe code is the three Landlock calls, `prctl`, `open(O_PATH)` and `fstat`, each with checked arguments and owned descriptors; its 48-byte attribute is safe on older kernels because the newer fields are zeroed.
3. No build script, no native code, no I/O beyond those calls.

Risk to weigh: a single publisher with no security policy; and F-L1, an unsound public function that the worker must not call until a fixed release.

Conditions:

- **L1.** The worker never calls `landlock::Erratum::current()` (enforce with `clippy.toml` `disallowed-methods` in the worker's package). Lift this with a delta audit of the release that carries #153.
- **L2.** The worker reports Landlock from `RestrictionStatus` (`ruleset` and `landlock`'s `effective_abi`), not from `restrict_self()` returning `Ok`; "Landlock filesystem rules" (design 4) means `ruleset` is `FullyEnforced` or `PartiallyEnforced` with `AccessFs` handled.
- **L3.** Required rules (the models folder; the render nodes for the Vulkan build) are built with `PathFd::new` and their errors handled; `path_beneath_rules()` only for optional rows.
- Re-audit on any version change, a change of crates.io owner, or an advisory.

### seccompiler 0.5.0: approve with conditions

Top reasons:

1. Pure Rust, two unsafe calls (`prctl`, `seccomp`) with correct structs; I checked the BPF arithmetic of every comparison, rule and chain.
2. From Firecracker and rust-vmm, used at scale (44M downloads), with an organisation, a security policy and code review behind it; the archived repository moved into the active monorepo.
3. Small enough to re-read on every update, and its output is a plain instruction list that the worker's tests can inspect.

Risk to weigh: F-S1 is a real gap that upstream has known about for months without a fix, so the worker carries its own guard indefinitely; and no release since March 2025.

Conditions:

- **S1.** On x86_64, before any other filter, the worker installs a short hand-written program (seccompiler's `sock_filter` fields are public) that kills the process when `nr` has `__X32_SYSCALL_BIT` set (`JGE 0x40000000`, as libseccomp does), after the same `arch` check. A test runs the compiled program over `seccomp_data` with an x32 `socket` number and expects the kill. Design 2a's line on other architectures says so.
- **S2.** Every condition on an argument the kernel reads as 32 bits uses `Dword`: `pid_t` (`kill`, `tgkill`, `prlimit64`, `sched_*`, `migrate_pages`), `setpriority`'s and `ioprio_set`'s `which` and `who`, `openat`'s flags, `prctl`'s option, `ioctl`'s request, `clone`'s flags (the kernel reads their low 32 bits).
- **S3.** The worker builds each `BTreeMap` with `entry().or_default().extend(…)`, not `collect()`, and a test checks that every syscall on the deny list appears in the compiled program.
- **S4.** `json` stays off; re-audit on any version change, a change of crates.io owner, or an advisory.

### enumflags2 0.7.12 and enumflags2_derive 0.7.12: approve

Top reasons: a long-used crate (181M downloads) whose unsafe code keeps a clear invariant; its one advisory is fixed since 0.7.7; the derive checks every value before writing its unsafe impl. Risk to weigh: one publisher. Re-audit on any version change.

## 7. Remediation

| Action | Effort | Reduces | Priority |
|---|---|---|---|
| **Worker: the x32 guard** (S1) and its test | S | F-S1 | 1 |
| **Design 2a:** say that the architecture check covers i386 only and that the worker adds the x32 guard; in 4a, ABI 7 on agentbox | S | F-S1 confusion | 1 |
| **Worker: `Dword` for 32-bit arguments** (S2), with a test that sets upper bits on each such argument and expects the rule to hold | S | F-S2 | 2 |
| **Worker: `disallowed-methods` for `Erratum::current`** (L1) | S | F-L1 | 2 |
| **Worker: rules map built by `entry`, with the coverage test** (S3) | S | F-S3 | 3 |
| **Worker: report from `RestrictionStatus`; required rules through `PathFd::new`** (L2, L3) | S | F-L2, F-L3 | 3 |
| **Later: `all_threads()` on ABI 8 and later**, so Landlock no longer depends on the worker having one thread at step 6 | S | Landlock missing when a driver started threads early | 4 |
| **Upstream:** comment on rust-vmm#93 with the use case and a patch (a `JGE` on bit 30 after the `nr` load), and report F-S5 | S | F-S1, F-S5 at the source | 4 |
| **Monitoring:** watch landlock #151/#153 for a release; watch rust-vmm#93; record the publishers (l0kod, alindima, meithecatte) and treat a change as a re-audit trigger | S | Late discovery | 2 |

### Alternatives

| Option | Verdict |
|---|---|
| **libseccomp through `libseccomp-rs`** | Handles x32 and multi-arch filters, but adds a C library linked from the system (ADR 0017 linking, another native supplier) to the one process meant to hold the least. No. |
| **Hand-written BPF for the whole filter** | No dependency, but the deny list with argument checks is a few hundred instructions whose jump offsets seccompiler computes for us; more risk than the crate. No; hand-write only the x32 guard (S1). |
| **`extrasafe`** | Builds on seccompiler and adds policy; more code to audit for nothing the worker needs. No. |
| **Landlock through raw `libc::syscall`** | Possible (three calls), but the compatibility handling across ABI 1 to 10 is what landlock gets right and the design relies on. No. |

## 8. Sources

**Earful**

- herdr-voice at 8ba65c2: `openspec/changes/isolate-speech-engine/{design.md,tasks.md}`, `docs/adrs/0020-accept-dependencies-by-tiered-trust.md`, `modules/earful/supply-chain/{README.md,config.toml,audits.toml}`, `scripts/check/vet.ts`.
- `cargo vet` with landlock and seccompiler added to a scratch worker crate (not committed): four crates unvetted (landlock, seccompiler, enumflags2, enumflags2_derive), and `Vetting Succeeded` with these audits.

**Crate sources** (SHA-256 checked against the lock file)

- https://static.crates.io/crates/landlock/landlock-0.4.8.crate, compared with https://github.com/landlock-lsm/rust-landlock/tree/v0.4.8.
- https://static.crates.io/crates/seccompiler/seccompiler-0.5.0.crate, compared with https://github.com/rust-vmm/seccompiler/tree/v0.5.0.
- https://static.crates.io/crates/enumflags2/enumflags2-0.7.12.crate and https://static.crates.io/crates/enumflags2_derive/enumflags2_derive-0.7.12.crate, compared with https://github.com/meithecatte/enumflags2/tree/v0.7.12.

**Upstream issues**

- landlock: https://github.com/landlock-lsm/rust-landlock/issues/151, https://github.com/landlock-lsm/rust-landlock/pull/153.
- seccompiler: https://github.com/rust-vmm/rust-vmm/issues/93, /issues/182, /issues/94, /issues/98.
- libseccomp's x32 handling: https://github.com/seccomp/libseccomp/blob/main/src/gen_bpf.c.

**Kernel checks on agentbox (6.18.63)**: `landlock_create_ruleset(NULL, 0, VERSION)` = 7, `(…, ERRATA)` = 15; an x32 `getpid` returns `ENOSYS`; `/proc/config.gz` has `# CONFIG_X86_X32_ABI is not set`.

**Registry, Scorecard and advisories**

- crates.io: https://crates.io/api/v1/crates/{landlock,seccompiler,enumflags2,enumflags2_derive} (owners, versions, `published_by`, reverse dependencies).
- OpenSSF Scorecard: https://api.securityscorecards.dev/projects/github.com/{landlock-lsm/rust-landlock,rust-vmm/seccompiler}.
- RustSec: https://github.com/rustsec/advisory-db/tree/main/crates (RUSTSEC-2023-0035 for enumflags2; none for the others).
- Imported audits: https://raw.githubusercontent.com/google/supply-chain/main/audits.toml (enumflags2 0.7.7 and 0.7.8, seccompiler 0.3.0); nothing in the other six imported sets.

## Decision

- **Status:** Approved: landlock 0.4.8 and seccompiler 0.5.0 with conditions, enumflags2 and enumflags2_derive 0.7.12
  as they are.
- **By:** @dafrick
- **Date:** 2026-12-27
- **Conditions:** L1 to L3 and S1 to S4 of section 6, carried as worker tasks; the follow-ups of section 7 as issues.
- **Comments:** Approved on the review page as recommended.
