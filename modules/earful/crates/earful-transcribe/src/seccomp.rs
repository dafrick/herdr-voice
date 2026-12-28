//! The system call filter (isolate-speech-engine design 2a; conditions S1–S4 of `supply-chain/reviews/sandbox.md`
//! section 6). A deny list with argument checks, not an allowlist: what it refuses gets `EPERM`, so a library that only
//! probes fails cleanly, `clone3` and `openat2` get `ENOSYS`, so the C library falls back to calls whose flags the
//! filter can read, and a call with another architecture's numbers kills the process.
//!
//! Three programs, installed in this order with `TSYNC` ([`install`]):
//!
//! 1. on x86_64, [`x32_guard`]: a short program of its own that kills an x32 call, which seccompiler's architecture
//!    check lets through (S1);
//! 2. the `ENOSYS` filter;
//! 3. the deny list, last, since it refuses `seccomp` itself.
//!
//! The kernel takes the strictest action of all the programs, and of two errno results the newest program's.
//!
//! Every condition on an argument the kernel reads as 32 bits compares only its low half (`Dword`, S2), and every
//! rule list is built with `entry().or_default().extend(…)` (S3), so a call named twice keeps both rules.

use std::collections::BTreeMap;

use seccompiler::{
    BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter,
    SeccompRule, TargetArch, sock_filter,
};

/// x86_64's `AUDIT_ARCH_X86_64` (`EM_X86_64 | __AUDIT_ARCH_64BIT | __AUDIT_ARCH_LE`).
pub const AUDIT_ARCH_X86_64: u32 = 62 | 0x8000_0000 | 0x4000_0000;
/// x32 calls carry `AUDIT_ARCH_X86_64` too and differ only by this bit in the call number.
pub const X32_SYSCALL_BIT: u32 = 0x4000_0000;

/// Calls libc 0.2.191 does not have for both targets yet, from the kernel's generic table (the same numbers on
/// x86_64 and aarch64): `process_madvise` and `process_mrelease` (5.10, 5.15) act on another process through a pidfd,
/// `lsm_set_self_attr` (6.8) changes the worker's own security labels, `fchmodat2` (6.6), `setxattrat` and
/// `removexattrat` (6.13) and `file_setattr` (6.17) change a file, `open_tree_attr` (6.15) is the new mount API.
const SYS_PROCESS_MADVISE: i64 = 440;
const SYS_PROCESS_MRELEASE: i64 = 448;
const SYS_FCHMODAT2: i64 = 452;
const SYS_LSM_SET_SELF_ATTR: i64 = 460;
const SYS_SETXATTRAT: i64 = 463;
const SYS_REMOVEXATTRAT: i64 = 466;
const SYS_OPEN_TREE_ATTR: i64 = 467;
const SYS_FILE_SETATTR: i64 = 469;
/// x86_64's `utime`, older than `utimes`.
#[cfg(target_arch = "x86_64")]
const SYS_UTIME: i64 = 132;
/// `ioctl` requests that change a file's inode flags on a descriptor opened only to read, as `file_setattr` does by
/// path: `FS_IOC_SETFLAGS` (`_IOW('f', 2, long)`) and `FS_IOC_FSSETXATTR` (`_IOW('X', 32, struct fsxattr)`).
const FS_IOC_SETFLAGS: u64 = 0x4008_6602;
const FS_IOC_FSSETXATTR: u64 = 0x401c_5820;
/// `setpriority`'s `PRIO_PROCESS` and `ioprio_set`'s `IOPRIO_WHO_PROCESS`.
const PRIO_PROCESS: u64 = 0;
const IOPRIO_WHO_PROCESS: u64 = 1;
/// `prctl`'s `PR_SET_DUMPABLE`.
const PR_SET_DUMPABLE: u64 = 4;
/// The `CLONE_NEW*` flags `clone` takes (`CLONE_NEWTIME` is `clone3`'s and `unshare`'s only: in `clone`'s flags its
/// bit is part of the exit signal).
const CLONE_NEW: [u64; 7] = [
    libc::CLONE_NEWNS as u64,
    libc::CLONE_NEWCGROUP as u64,
    libc::CLONE_NEWUTS as u64,
    libc::CLONE_NEWIPC as u64,
    libc::CLONE_NEWUSER as u64,
    libc::CLONE_NEWPID as u64,
    libc::CLONE_NEWNET as u64,
];

/// Whether the worker gets the content half of the write filter of design 2a (opening to write, creating, removing,
/// renaming, linking): the CPU builds do; the Vulkan build, which writes render nodes and its shader cache, does not,
/// and has Landlock for that instead. The metadata half (mode, owner, times, attributes, inode flags), which Landlock
/// cannot stand in for, is in every build.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Writes {
    Refused,
    Allowed,
}

/// One entry of the deny list: the call, and when it is refused.
#[derive(Debug, Clone)]
pub struct Denied {
    pub name: &'static str,
    pub nr: i64,
    /// No rule: always refused. Otherwise refused when any rule holds (each rule: all its conditions).
    pub rules: Vec<SeccompRule>,
}

fn cond(arg: u8, len: SeccompCmpArgLen, op: SeccompCmpOp, value: u64) -> SeccompCondition {
    SeccompCondition::new(arg, len, op, value).expect("a valid condition")
}

/// A condition on the low 32 bits of an argument (S2).
fn dword(arg: u8, op: SeccompCmpOp, value: u64) -> SeccompCondition {
    cond(arg, SeccompCmpArgLen::Dword, op, value)
}

fn rule(conditions: Vec<SeccompCondition>) -> SeccompRule {
    SeccompRule::new(conditions).expect("a rule with conditions")
}

/// Refused unless the pid argument `arg` is 0 or the worker's own.
fn other_pid(arg: u8, own: u32) -> SeccompRule {
    rule(vec![
        dword(arg, SeccompCmpOp::Ne, 0),
        dword(arg, SeccompCmpOp::Ne, u64::from(own)),
    ])
}

/// Refused when the flag argument `arg` has `flag` set.
fn flag_set(arg: u8, flag: u64) -> SeccompRule {
    rule(vec![dword(arg, SeccompCmpOp::MaskedEq(flag), flag)])
}

/// The deny list of design 2a for a worker whose pid is `own`: with the write filter's metadata half always, and its
/// content half when `writes` is refused.
pub fn deny_list(own: u32, writes: Writes) -> Vec<Denied> {
    let always = |name, nr| Denied {
        name,
        nr,
        rules: vec![],
    };
    let when = |name, nr, rules| Denied { name, nr, rules };
    let mut list = vec![
        // No sockets of any kind; `recvmsg` stays, the models arrive with `SCM_RIGHTS`.
        always("socket", libc::SYS_socket),
        always("socketpair", libc::SYS_socketpair),
        always("connect", libc::SYS_connect),
        always("bind", libc::SYS_bind),
        always("listen", libc::SYS_listen),
        always("accept", libc::SYS_accept),
        always("accept4", libc::SYS_accept4),
        always("sendto", libc::SYS_sendto),
        always("sendmsg", libc::SYS_sendmsg),
        always("sendmmsg", libc::SYS_sendmmsg),
        // No kernel keyring.
        always("add_key", libc::SYS_add_key),
        always("request_key", libc::SYS_request_key),
        always("keyctl", libc::SYS_keyctl),
        // No programs and no new processes: `clone` only for a thread, in no new namespace.
        always("execve", libc::SYS_execve),
        always("execveat", libc::SYS_execveat),
        // No reach into other processes.
        always("ptrace", libc::SYS_ptrace),
        always("process_vm_readv", libc::SYS_process_vm_readv),
        always("process_vm_writev", libc::SYS_process_vm_writev),
        always("pidfd_open", libc::SYS_pidfd_open),
        always("pidfd_getfd", libc::SYS_pidfd_getfd),
        always("pidfd_send_signal", libc::SYS_pidfd_send_signal),
        always("tkill", libc::SYS_tkill),
        always("rt_sigqueueinfo", libc::SYS_rt_sigqueueinfo),
        always("rt_tgsigqueueinfo", libc::SYS_rt_tgsigqueueinfo),
        always("process_madvise", SYS_PROCESS_MADVISE),
        always("process_mrelease", SYS_PROCESS_MRELEASE),
        when(
            "kill",
            libc::SYS_kill,
            vec![rule(vec![dword(0, SeccompCmpOp::Ne, u64::from(own))])],
        ),
        when(
            "tgkill",
            libc::SYS_tgkill,
            vec![rule(vec![dword(0, SeccompCmpOp::Ne, u64::from(own))])],
        ),
        // No limits or scheduling of other processes.
        when("prlimit64", libc::SYS_prlimit64, vec![other_pid(0, own)]),
        when(
            "sched_setaffinity",
            libc::SYS_sched_setaffinity,
            vec![other_pid(0, own)],
        ),
        when(
            "sched_setscheduler",
            libc::SYS_sched_setscheduler,
            vec![other_pid(0, own)],
        ),
        when(
            "sched_setparam",
            libc::SYS_sched_setparam,
            vec![other_pid(0, own)],
        ),
        when(
            "sched_setattr",
            libc::SYS_sched_setattr,
            vec![other_pid(0, own)],
        ),
        when(
            "migrate_pages",
            libc::SYS_migrate_pages,
            vec![other_pid(0, own)],
        ),
        when(
            "setpriority",
            libc::SYS_setpriority,
            vec![
                rule(vec![dword(0, SeccompCmpOp::Ne, PRIO_PROCESS)]),
                other_pid(1, own),
            ],
        ),
        when(
            "ioprio_set",
            libc::SYS_ioprio_set,
            vec![
                rule(vec![dword(0, SeccompCmpOp::Ne, IOPRIO_WHO_PROCESS)]),
                other_pid(1, own),
            ],
        ),
        // No terminal tricks and no inode flags, on the request's low 32 bits as the kernel reads it.
        when("ioctl", libc::SYS_ioctl, ioctl_rules()),
        // No way past the filter or out of the namespace.
        always("io_uring_setup", libc::SYS_io_uring_setup),
        always("io_uring_enter", libc::SYS_io_uring_enter),
        always("io_uring_register", libc::SYS_io_uring_register),
        always("unshare", libc::SYS_unshare),
        always("setns", libc::SYS_setns),
        always("mount", libc::SYS_mount),
        always("umount2", libc::SYS_umount2),
        always("open_tree", libc::SYS_open_tree),
        always("open_tree_attr", SYS_OPEN_TREE_ATTR),
        always("move_mount", libc::SYS_move_mount),
        always("fsopen", libc::SYS_fsopen),
        always("fsconfig", libc::SYS_fsconfig),
        always("fsmount", libc::SYS_fsmount),
        always("fspick", libc::SYS_fspick),
        always("mount_setattr", libc::SYS_mount_setattr),
        always("pivot_root", libc::SYS_pivot_root),
        always("chroot", libc::SYS_chroot),
        always("bpf", libc::SYS_bpf),
        always("perf_event_open", libc::SYS_perf_event_open),
        always("userfaultfd", libc::SYS_userfaultfd),
        always("kexec_load", libc::SYS_kexec_load),
        always("kexec_file_load", libc::SYS_kexec_file_load),
        always("init_module", libc::SYS_init_module),
        always("finit_module", libc::SYS_finit_module),
        always("delete_module", libc::SYS_delete_module),
        always("personality", libc::SYS_personality),
        always("lsm_set_self_attr", SYS_LSM_SET_SELF_ATTR),
        always("seccomp", libc::SYS_seccomp),
        when(
            "prctl",
            libc::SYS_prctl,
            // `PR_SET_DUMPABLE` to anything but 0; the option is an `int`, its value an `unsigned long`.
            vec![rule(vec![
                dword(0, SeccompCmpOp::Eq, PR_SET_DUMPABLE),
                cond(1, SeccompCmpArgLen::Qword, SeccompCmpOp::Ne, 0),
            ])],
        ),
        // No path truncation.
        always("truncate", libc::SYS_truncate),
    ];
    let mut clone = vec![rule(vec![dword(
        0,
        SeccompCmpOp::MaskedEq(libc::CLONE_THREAD as u64),
        0,
    )])];
    clone.extend(CLONE_NEW.iter().map(|&flag| flag_set(0, flag)));
    list.push(when("clone", libc::SYS_clone, clone));
    #[cfg(target_arch = "x86_64")]
    list.extend([
        always("fork", libc::SYS_fork),
        always("vfork", libc::SYS_vfork),
    ]);

    if writes == Writes::Refused {
        let opened_to_write = |arg| {
            [libc::O_WRONLY, libc::O_RDWR, libc::O_CREAT, libc::O_TRUNC]
                .into_iter()
                .map(|flag| flag_set(arg, flag as u64))
                .collect::<Vec<_>>()
        };
        list.push(when("openat", libc::SYS_openat, opened_to_write(2)));
        list.extend([
            always("renameat", libc::SYS_renameat),
            always("renameat2", libc::SYS_renameat2),
            always("linkat", libc::SYS_linkat),
            always("symlinkat", libc::SYS_symlinkat),
            always("unlinkat", libc::SYS_unlinkat),
            always("mkdirat", libc::SYS_mkdirat),
            always("mknodat", libc::SYS_mknodat),
        ]);
        #[cfg(target_arch = "x86_64")]
        {
            list.push(when("open", libc::SYS_open, opened_to_write(1)));
            list.extend([
                always("creat", libc::SYS_creat),
                always("rename", libc::SYS_rename),
                always("link", libc::SYS_link),
                always("symlink", libc::SYS_symlink),
                always("unlink", libc::SYS_unlink),
                always("rmdir", libc::SYS_rmdir),
                always("mkdir", libc::SYS_mkdir),
                always("mknod", libc::SYS_mknod),
            ]);
        }
    }

    // The metadata half, in every build: a file's mode, owner, times and attributes. Landlock has no right for
    // these (up to ABI 7 at least), so in the Vulkan build, which has no content half, they stay refused here.
    list.extend([
        always("fchmod", libc::SYS_fchmod),
        always("fchmodat", libc::SYS_fchmodat),
        always("fchmodat2", SYS_FCHMODAT2),
        always("fchown", libc::SYS_fchown),
        always("fchownat", libc::SYS_fchownat),
        always("utimensat", libc::SYS_utimensat),
        always("setxattr", libc::SYS_setxattr),
        always("lsetxattr", libc::SYS_lsetxattr),
        always("fsetxattr", libc::SYS_fsetxattr),
        always("removexattr", libc::SYS_removexattr),
        always("lremovexattr", libc::SYS_lremovexattr),
        always("fremovexattr", libc::SYS_fremovexattr),
        always("setxattrat", SYS_SETXATTRAT),
        always("removexattrat", SYS_REMOVEXATTRAT),
        always("file_setattr", SYS_FILE_SETATTR),
    ]);
    #[cfg(target_arch = "x86_64")]
    list.extend([
        always("chmod", libc::SYS_chmod),
        always("chown", libc::SYS_chown),
        always("lchown", libc::SYS_lchown),
        always("utimes", libc::SYS_utimes),
        always("futimesat", libc::SYS_futimesat),
        always("utime", SYS_UTIME),
    ]);
    list
}

/// `ioctl`'s rules: the terminal requests and the inode flag requests (the metadata half, every build).
fn ioctl_rules() -> Vec<SeccompRule> {
    [
        libc::TIOCSTI,
        libc::TIOCLINUX,
        FS_IOC_SETFLAGS,
        FS_IOC_FSSETXATTR,
    ]
    .into_iter()
    .map(|request| rule(vec![dword(1, SeccompCmpOp::Eq, request)]))
    .collect()
}

/// The calls that get `ENOSYS`: `clone3` (its flags are in a struct), and with the content half `openat2` (so are its
/// open flags).
pub fn not_implemented(writes: Writes) -> Vec<(&'static str, i64)> {
    let mut list = vec![("clone3", libc::SYS_clone3)];
    if writes == Writes::Refused {
        list.push(("openat2", libc::SYS_openat2));
    }
    list
}

/// The rules map of a list, each call's rules added to what it has (S3).
fn rules_map(
    list: impl IntoIterator<Item = (i64, Vec<SeccompRule>)>,
) -> BTreeMap<i64, Vec<SeccompRule>> {
    let mut map: BTreeMap<i64, Vec<SeccompRule>> = BTreeMap::new();
    for (nr, rules) in list {
        map.entry(nr).or_default().extend(rules);
    }
    map
}

fn target() -> Result<TargetArch, String> {
    TargetArch::try_from(std::env::consts::ARCH)
        .map_err(|e| format!("no system call filter for this architecture: {e}"))
}

fn compile(
    map: BTreeMap<i64, Vec<SeccompRule>>,
    on_match: SeccompAction,
) -> Result<BpfProgram, String> {
    let filter = SeccompFilter::new(map, SeccompAction::Allow, on_match, target()?)
        .map_err(|e| format!("the system call filter: {e}"))?;
    BpfProgram::try_from(filter).map_err(|e| format!("the system call filter: {e}"))
}

/// The `ENOSYS` program.
pub fn enosys_program(writes: Writes) -> Result<BpfProgram, String> {
    let map = rules_map(
        not_implemented(writes)
            .into_iter()
            .map(|(_, nr)| (nr, vec![])),
    );
    compile(map, SeccompAction::Errno(libc::ENOSYS as u32))
}

/// The deny list's program.
pub fn deny_program(own: u32, writes: Writes) -> Result<BpfProgram, String> {
    let map = rules_map(deny_list(own, writes).into_iter().map(|d| (d.nr, d.rules)));
    compile(map, SeccompAction::Errno(libc::EPERM as u32))
}

fn stmt(code: u32, k: u32) -> sock_filter {
    sock_filter {
        code: code as u16,
        jt: 0,
        jf: 0,
        k,
    }
}

fn jump(code: u32, k: u32, jt: u8, jf: u8) -> sock_filter {
    sock_filter {
        code: code as u16,
        jt,
        jf,
        k,
    }
}

/// The x32 guard (S1), as libseccomp does it: the `arch` check, then a kill for a call number with
/// `__X32_SYSCALL_BIT` set; any other call goes on to the next program.
pub fn x32_guard() -> BpfProgram {
    use libc::{BPF_ABS, BPF_JEQ, BPF_JGE, BPF_JMP, BPF_K, BPF_LD, BPF_RET, BPF_W};
    vec![
        stmt(BPF_LD | BPF_W | BPF_ABS, 4),
        jump(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
        stmt(BPF_RET | BPF_K, libc::SECCOMP_RET_KILL_PROCESS),
        stmt(BPF_LD | BPF_W | BPF_ABS, 0),
        jump(BPF_JMP | BPF_JGE | BPF_K, X32_SYSCALL_BIT, 0, 1),
        stmt(BPF_RET | BPF_K, libc::SECCOMP_RET_KILL_PROCESS),
        stmt(BPF_RET | BPF_K, libc::SECCOMP_RET_ALLOW),
    ]
}

/// The programs in the order [`install`] installs them.
pub fn programs(own: u32, writes: Writes) -> Result<Vec<BpfProgram>, String> {
    let mut programs = Vec::new();
    if cfg!(target_arch = "x86_64") {
        programs.push(x32_guard());
    }
    programs.push(enosys_program(writes)?);
    programs.push(deny_program(own, writes)?);
    Ok(programs)
}

/// Installs the filter on every thread of the worker, whose pid is `own` (design 2, step 8).
pub fn install(own: u32, writes: Writes) -> Result<(), String> {
    for program in programs(own, writes)? {
        seccompiler::apply_filter_all_threads(&program)
            .map_err(|e| format!("it cannot install its system call filter: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
