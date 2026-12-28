//! The programs run over `seccomp_data` by a small classic BPF interpreter, combined as the kernel combines several
//! filters: the strictest action wins, and of two equal ones the newest program's.

use super::*;

const OWN: u32 = 4242;
const OTHER: u64 = 777;
/// Bits a caller may set above the 32 the kernel reads (S2).
const UPPER: u64 = 0xdead_beef_0000_0000;

/// `struct seccomp_data`.
#[derive(Clone, Copy)]
struct Data {
    nr: u32,
    arch: u32,
    args: [u64; 6],
}

fn arch() -> u32 {
    match std::env::consts::ARCH {
        "x86_64" => AUDIT_ARCH_X86_64,
        "aarch64" => 183 | 0x8000_0000 | 0x4000_0000,
        other => panic!("no test for {other}"),
    }
}

fn call(nr: i64, args: &[u64]) -> Data {
    let mut all = [0u64; 6];
    all[..args.len()].copy_from_slice(args);
    Data {
        nr: nr as u32,
        arch: arch(),
        args: all,
    }
}

/// The 32-bit word at `offset` of `seccomp_data`, as `BPF_LD | BPF_W | BPF_ABS` reads it (little-endian).
fn word(data: &Data, offset: u32) -> u32 {
    match offset {
        0 => data.nr,
        4 => data.arch,
        16..=63 if offset.is_multiple_of(4) => {
            let arg = data.args[((offset - 16) / 8) as usize];
            if (offset - 16).is_multiple_of(8) {
                arg as u32
            } else {
                (arg >> 32) as u32
            }
        }
        _ => panic!("a load at offset {offset}"),
    }
}

/// Runs one program; panics on an instruction the filters do not use.
fn run(program: &[sock_filter], data: &Data) -> u32 {
    let (mut a, mut pc) = (0u32, 0usize);
    loop {
        let i = &program[pc];
        let code = u32::from(i.code);
        pc += 1;
        match code {
            c if c == libc::BPF_LD | libc::BPF_W | libc::BPF_ABS => a = word(data, i.k),
            c if c == libc::BPF_ALU | libc::BPF_AND | libc::BPF_K => a &= i.k,
            c if c == libc::BPF_RET | libc::BPF_K => return i.k,
            c if c == libc::BPF_JMP | libc::BPF_JA => pc += i.k as usize,
            c if c & 0x07 == libc::BPF_JMP => {
                let taken = match c & 0xf0 {
                    x if x == libc::BPF_JEQ => a == i.k,
                    x if x == libc::BPF_JGT => a > i.k,
                    x if x == libc::BPF_JGE => a >= i.k,
                    x if x == libc::BPF_JSET => a & i.k != 0,
                    _ => panic!("jump {c:#x}"),
                };
                pc += usize::from(if taken { i.jt } else { i.jf });
            }
            _ => panic!("instruction {code:#x}"),
        }
    }
}

/// The kernel's verdict over every program, oldest first: the action with the lowest value as a signed number
/// (kill before errno before allow), the newest of equals.
fn verdict(programs: &[BpfProgram], data: &Data) -> u32 {
    let mut result = libc::SECCOMP_RET_ALLOW;
    for program in programs.iter().rev() {
        let ret = run(program, data);
        if ((ret & 0xffff_0000) as i32) < ((result & 0xffff_0000) as i32) {
            result = ret;
        }
    }
    result
}

const ALLOW: u32 = libc::SECCOMP_RET_ALLOW;
const KILL: u32 = libc::SECCOMP_RET_KILL_PROCESS;
const EPERM: u32 = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
const ENOSYS: u32 = libc::SECCOMP_RET_ERRNO | libc::ENOSYS as u32;

fn cpu() -> Vec<BpfProgram> {
    programs(OWN, Writes::Refused).unwrap()
}

fn on(nr: i64, args: &[u64]) -> u32 {
    verdict(&cpu(), &call(nr, args))
}

#[test]
#[cfg(target_arch = "x86_64")]
fn an_x32_call_kills() {
    let socket = call(i64::from(X32_SYSCALL_BIT) + libc::SYS_socket, &[]);
    assert_eq!(run(&x32_guard(), &socket), KILL);
    assert_eq!(verdict(&cpu(), &socket), KILL);
    let getpid = call(i64::from(X32_SYSCALL_BIT) + libc::SYS_getpid, &[]);
    assert_eq!(verdict(&cpu(), &getpid), KILL);
    // The guard comes first, and lets every x86_64 call go on to the rest.
    assert_eq!(cpu()[0], x32_guard());
    assert_eq!(run(&x32_guard(), &call(libc::SYS_socket, &[])), ALLOW);
    assert_eq!(on(libc::SYS_socket, &[]), EPERM);
}

#[test]
fn another_architectures_call_kills() {
    let mut i386 = call(libc::SYS_getpid, &[]);
    i386.arch = 3 | 0x4000_0000; // AUDIT_ARCH_I386
    assert_eq!(verdict(&cpu(), &i386), KILL);
}

#[test]
fn every_call_on_the_deny_list_is_in_the_program_and_refused() {
    for writes in [Writes::Refused, Writes::Allowed] {
        let program = deny_program(OWN, writes).unwrap();
        let all = programs(OWN, writes).unwrap();
        for denied in deny_list(OWN, writes) {
            let jeq = u32::from(libc::BPF_JMP as u16 | libc::BPF_JEQ as u16);
            assert!(
                program
                    .iter()
                    .any(|i| u32::from(i.code) == jeq && i.k == denied.nr as u32),
                "{} is not in the program",
                denied.name
            );
            if denied.rules.is_empty() {
                assert_eq!(
                    verdict(&all, &call(denied.nr, &[])),
                    EPERM,
                    "{}",
                    denied.name
                );
            }
        }
    }
}

#[test]
fn a_call_named_twice_keeps_both_rules() {
    let first = rule(vec![dword(0, SeccompCmpOp::Eq, 1)]);
    let second = rule(vec![dword(0, SeccompCmpOp::Eq, 2)]);
    let map = rules_map([
        (libc::SYS_ioctl, vec![first]),
        (libc::SYS_ioctl, vec![second]),
    ]);
    assert_eq!(map[&libc::SYS_ioctl].len(), 2);
    let program = compile(map, SeccompAction::Errno(libc::EPERM as u32)).unwrap();
    assert_eq!(run(&program, &call(libc::SYS_ioctl, &[1])), EPERM);
    assert_eq!(run(&program, &call(libc::SYS_ioctl, &[2])), EPERM);
    assert_eq!(run(&program, &call(libc::SYS_ioctl, &[3])), ALLOW);
}

#[test]
fn what_the_engine_needs_is_allowed() {
    let thread = (libc::CLONE_VM
        | libc::CLONE_FS
        | libc::CLONE_FILES
        | libc::CLONE_SIGHAND
        | libc::CLONE_THREAD
        | libc::CLONE_SYSVSEM
        | libc::CLONE_SETTLS
        | libc::CLONE_PARENT_SETTID
        | libc::CLONE_CHILD_CLEARTID) as u64;
    for (name, nr, args) in [
        ("read", libc::SYS_read, vec![]),
        ("write", libc::SYS_write, vec![]),
        ("recvmsg", libc::SYS_recvmsg, vec![]),
        ("mmap", libc::SYS_mmap, vec![]),
        ("futex", libc::SYS_futex, vec![]),
        ("clone for a thread", libc::SYS_clone, vec![thread]),
        (
            "openat to read",
            libc::SYS_openat,
            vec![0, 0, libc::O_RDONLY as u64 | libc::O_CLOEXEC as u64],
        ),
        (
            "kill itself",
            libc::SYS_kill,
            vec![u64::from(OWN), libc::SIGABRT as u64],
        ),
        (
            "tgkill itself",
            libc::SYS_tgkill,
            vec![u64::from(OWN), 4243, 6],
        ),
        ("its own limits", libc::SYS_prlimit64, vec![0]),
        (
            "its own limits by pid",
            libc::SYS_prlimit64,
            vec![u64::from(OWN)],
        ),
        ("its own affinity", libc::SYS_sched_setaffinity, vec![0]),
        (
            "its own priority",
            libc::SYS_setpriority,
            vec![PRIO_PROCESS, 0, 10],
        ),
        (
            "a terminal size",
            libc::SYS_ioctl,
            vec![1, libc::TIOCGWINSZ],
        ),
        (
            "a thread name",
            libc::SYS_prctl,
            vec![libc::PR_SET_NAME as u64],
        ),
        (
            "not dumpable again",
            libc::SYS_prctl,
            vec![PR_SET_DUMPABLE, 0],
        ),
    ] {
        assert_eq!(on(nr, &args), ALLOW, "{name}");
    }
}

#[test]
fn clone3_and_openat2_get_enosys() {
    assert_eq!(on(libc::SYS_clone3, &[]), ENOSYS);
    assert_eq!(on(libc::SYS_openat2, &[]), ENOSYS);
    let vulkan = programs(OWN, Writes::Allowed).unwrap();
    assert_eq!(verdict(&vulkan, &call(libc::SYS_clone3, &[])), ENOSYS);
    assert_eq!(verdict(&vulkan, &call(libc::SYS_openat2, &[])), ALLOW);
}

#[test]
fn processes_namespaces_and_other_processes_are_refused() {
    let vfork = (libc::CLONE_VM | libc::CLONE_VFORK | libc::SIGCHLD) as u64;
    assert_eq!(on(libc::SYS_clone, &[vfork]), EPERM, "a process");
    let thread = (libc::CLONE_VM | libc::CLONE_THREAD | libc::CLONE_SIGHAND) as u64;
    for flag in CLONE_NEW {
        assert_eq!(on(libc::SYS_clone, &[thread | flag]), EPERM, "{flag:#x}");
    }
    for pid in [0, u64::MAX, OTHER] {
        assert_eq!(on(libc::SYS_kill, &[pid, 0]), EPERM, "kill {pid}");
        assert_eq!(on(libc::SYS_tgkill, &[pid, 1, 0]), EPERM, "tgkill {pid}");
    }
    for nr in [
        libc::SYS_prlimit64,
        libc::SYS_sched_setaffinity,
        libc::SYS_sched_setscheduler,
        libc::SYS_sched_setparam,
        libc::SYS_sched_setattr,
        libc::SYS_migrate_pages,
    ] {
        assert_eq!(on(nr, &[OTHER]), EPERM, "{nr}");
    }
    assert_eq!(on(libc::SYS_setpriority, &[PRIO_PROCESS, OTHER]), EPERM);
    assert_eq!(on(libc::SYS_setpriority, &[1, 0]), EPERM, "a process group");
    assert_eq!(
        on(libc::SYS_ioprio_set, &[IOPRIO_WHO_PROCESS, OTHER]),
        EPERM
    );
    assert_eq!(on(libc::SYS_ioprio_set, &[2, 0]), EPERM, "a process group");
    assert_eq!(on(libc::SYS_ioctl, &[0, libc::TIOCSTI]), EPERM);
    assert_eq!(on(libc::SYS_ioctl, &[0, libc::TIOCLINUX]), EPERM);
    assert_eq!(on(libc::SYS_prctl, &[PR_SET_DUMPABLE, 1]), EPERM);
}

#[test]
fn upper_bits_on_a_32_bit_argument_change_nothing() {
    let thread = (libc::CLONE_VM | libc::CLONE_THREAD | libc::CLONE_SIGHAND) as u64;
    // Refused with the upper bits set, as without.
    for (name, nr, args) in [
        ("kill", libc::SYS_kill, vec![OTHER | UPPER]),
        ("tgkill", libc::SYS_tgkill, vec![OTHER | UPPER]),
        ("prlimit64", libc::SYS_prlimit64, vec![OTHER | UPPER]),
        (
            "sched_setaffinity",
            libc::SYS_sched_setaffinity,
            vec![OTHER | UPPER],
        ),
        (
            "sched_setscheduler",
            libc::SYS_sched_setscheduler,
            vec![OTHER | UPPER],
        ),
        (
            "sched_setparam",
            libc::SYS_sched_setparam,
            vec![OTHER | UPPER],
        ),
        (
            "sched_setattr",
            libc::SYS_sched_setattr,
            vec![OTHER | UPPER],
        ),
        (
            "migrate_pages",
            libc::SYS_migrate_pages,
            vec![OTHER | UPPER],
        ),
        (
            "setpriority which",
            libc::SYS_setpriority,
            vec![1 | UPPER, 0],
        ),
        (
            "setpriority who",
            libc::SYS_setpriority,
            vec![PRIO_PROCESS | UPPER, OTHER | UPPER],
        ),
        ("ioprio_set which", libc::SYS_ioprio_set, vec![2 | UPPER, 0]),
        (
            "ioprio_set who",
            libc::SYS_ioprio_set,
            vec![IOPRIO_WHO_PROCESS | UPPER, OTHER | UPPER],
        ),
        (
            "openat",
            libc::SYS_openat,
            vec![0, 0, libc::O_WRONLY as u64 | UPPER],
        ),
        ("prctl", libc::SYS_prctl, vec![PR_SET_DUMPABLE | UPPER, 1]),
        ("ioctl", libc::SYS_ioctl, vec![0, libc::TIOCSTI | UPPER]),
        (
            "clone",
            libc::SYS_clone,
            vec![(libc::CLONE_VM | libc::SIGCHLD) as u64 | UPPER],
        ),
        (
            "clone",
            libc::SYS_clone,
            vec![thread | libc::CLONE_NEWUSER as u64 | UPPER],
        ),
    ] {
        assert_eq!(on(nr, &args), EPERM, "{name}");
    }
    // Allowed with the upper bits set: the kernel reads the worker's own pid, or 0.
    assert_eq!(on(libc::SYS_kill, &[u64::from(OWN) | UPPER]), ALLOW);
    assert_eq!(on(libc::SYS_prlimit64, &[UPPER]), ALLOW);
    assert_eq!(on(libc::SYS_clone, &[thread | UPPER]), ALLOW);
}

#[test]
fn the_write_filter_refuses_every_way_to_change_a_file() {
    for flag in [libc::O_WRONLY, libc::O_RDWR, libc::O_CREAT, libc::O_TRUNC] {
        assert_eq!(
            on(libc::SYS_openat, &[0, 0, flag as u64]),
            EPERM,
            "{flag:#o}"
        );
    }
    #[cfg(target_arch = "x86_64")]
    {
        assert_eq!(on(libc::SYS_open, &[0, libc::O_RDWR as u64]), EPERM);
        assert_eq!(on(libc::SYS_open, &[0, libc::O_RDONLY as u64]), ALLOW);
    }
    // Without it, as the Vulkan build will run, those calls are allowed.
    let vulkan = programs(OWN, Writes::Allowed).unwrap();
    assert_eq!(
        verdict(
            &vulkan,
            &call(libc::SYS_openat, &[0, 0, libc::O_RDWR as u64])
        ),
        ALLOW
    );
    assert_eq!(verdict(&vulkan, &call(libc::SYS_unlinkat, &[])), ALLOW);
    assert_eq!(verdict(&vulkan, &call(libc::SYS_truncate, &[])), EPERM);
    assert_eq!(verdict(&vulkan, &call(libc::SYS_socket, &[])), EPERM);
}

#[test]
#[cfg(target_arch = "x86_64")]
fn the_x32_guard_starts_at_the_x32_bit_exactly() {
    // 0x40000000 is x32's `read`: the first x32 number. One below is no x32 call, and goes on to the next program.
    assert_eq!(
        run(&x32_guard(), &call(i64::from(X32_SYSCALL_BIT), &[])),
        KILL
    );
    assert_eq!(
        run(&x32_guard(), &call(i64::from(X32_SYSCALL_BIT) - 1, &[])),
        ALLOW
    );
    assert_eq!(run(&x32_guard(), &call(i64::from(u32::MAX), &[])), KILL);
}

/// Design 2a's deny list, by name: dropping or adding a call there and here, together, is the review.
const DESIGN_2A: &[&str] = &[
    // No sockets of any kind.
    "socket",
    "socketpair",
    "connect",
    "bind",
    "listen",
    "accept",
    "accept4",
    "sendto",
    "sendmsg",
    "sendmmsg",
    // No kernel keyring.
    "add_key",
    "request_key",
    "keyctl",
    // No programs and no new processes.
    "execve",
    "execveat",
    "clone",
    // No reach into other processes.
    "ptrace",
    "process_vm_readv",
    "process_vm_writev",
    "process_madvise",
    "process_mrelease",
    "pidfd_open",
    "pidfd_getfd",
    "pidfd_send_signal",
    "tkill",
    "rt_sigqueueinfo",
    "rt_tgsigqueueinfo",
    "kill",
    "tgkill",
    // No limits or scheduling of other processes.
    "prlimit64",
    "sched_setaffinity",
    "sched_setscheduler",
    "sched_setparam",
    "sched_setattr",
    "migrate_pages",
    "setpriority",
    "ioprio_set",
    // No terminal tricks (and, with the write filter, no inode flags).
    "ioctl",
    // No way past the filter or out of the namespace.
    "io_uring_setup",
    "io_uring_enter",
    "io_uring_register",
    "unshare",
    "setns",
    "mount",
    "umount2",
    "open_tree",
    "open_tree_attr",
    "move_mount",
    "fsopen",
    "fsconfig",
    "fsmount",
    "fspick",
    "mount_setattr",
    "pivot_root",
    "chroot",
    "bpf",
    "perf_event_open",
    "userfaultfd",
    "kexec_load",
    "kexec_file_load",
    "init_module",
    "finit_module",
    "delete_module",
    "personality",
    "seccomp",
    "lsm_set_self_attr",
    "prctl",
    // No path truncation.
    "truncate",
];
#[cfg(target_arch = "x86_64")]
const DESIGN_2A_X86_64: &[&str] = &["fork", "vfork"];
#[cfg(not(target_arch = "x86_64"))]
const DESIGN_2A_X86_64: &[&str] = &[];
/// The content half of the write filter of design 2a: the CPU builds only.
const WRITE_FILTER: &[&str] = &[
    "openat",
    "renameat",
    "renameat2",
    "linkat",
    "symlinkat",
    "unlinkat",
    "mkdirat",
    "mknodat",
];
/// Its metadata half, which Landlock has no right for: every build, the Vulkan one included.
const METADATA_FILTER: &[&str] = &[
    "fchmod",
    "fchmodat",
    "fchmodat2",
    "fchown",
    "fchownat",
    "utimensat",
    "setxattr",
    "lsetxattr",
    "fsetxattr",
    "setxattrat",
    "removexattr",
    "lremovexattr",
    "fremovexattr",
    "removexattrat",
    "file_setattr",
];
#[cfg(target_arch = "x86_64")]
const WRITE_FILTER_X86_64: &[&str] = &[
    "open", "creat", "rename", "link", "symlink", "unlink", "rmdir", "mkdir", "mknod",
];
#[cfg(not(target_arch = "x86_64"))]
const WRITE_FILTER_X86_64: &[&str] = &[];
#[cfg(target_arch = "x86_64")]
const METADATA_FILTER_X86_64: &[&str] =
    &["chmod", "chown", "lchown", "utime", "utimes", "futimesat"];
#[cfg(not(target_arch = "x86_64"))]
const METADATA_FILTER_X86_64: &[&str] = &[];

fn names(list: &[&str]) -> std::collections::BTreeSet<String> {
    list.iter().map(|n| n.to_string()).collect()
}

#[test]
fn the_deny_list_is_design_2a() {
    let listed = |writes| -> std::collections::BTreeSet<String> {
        deny_list(OWN, writes)
            .iter()
            .map(|d| d.name.to_string())
            .collect()
    };
    let mut expected = names(DESIGN_2A);
    expected.extend(names(DESIGN_2A_X86_64));
    expected.extend(names(METADATA_FILTER));
    expected.extend(names(METADATA_FILTER_X86_64));
    // The Vulkan build: design 2a's list and the metadata half of the write filter.
    assert_eq!(listed(Writes::Allowed), expected);
    assert_eq!(deny_list(OWN, Writes::Allowed).len(), expected.len());
    expected.extend(names(WRITE_FILTER));
    expected.extend(names(WRITE_FILTER_X86_64));
    assert_eq!(listed(Writes::Refused), expected);
    // Each name once: a second entry would be a second list of rules, merged only by the map.
    assert_eq!(deny_list(OWN, Writes::Refused).len(), expected.len());
}

/// `FS_IOC_SETFLAGS` (`_IOW('f', 2, long)`) and `FS_IOC_FSSETXATTR` (`_IOW('X', 32, struct fsxattr)`).
const FS_IOC_SETFLAGS: u64 = 0x4008_6602;
const FS_IOC_FSSETXATTR: u64 = 0x401c_5820;

#[test]
fn the_newer_calls_that_change_a_file_are_refused() {
    let vulkan = programs(OWN, Writes::Allowed).unwrap();
    let mut calls = vec![
        ("setxattrat", 463, vec![]),
        ("removexattrat", 466, vec![]),
        ("file_setattr", 469, vec![]),
        (
            "ioctl FS_IOC_SETFLAGS",
            libc::SYS_ioctl,
            vec![3, FS_IOC_SETFLAGS],
        ),
        (
            "ioctl FS_IOC_SETFLAGS, upper bits",
            libc::SYS_ioctl,
            vec![3, FS_IOC_SETFLAGS | UPPER],
        ),
        (
            "ioctl FS_IOC_FSSETXATTR",
            libc::SYS_ioctl,
            vec![3, FS_IOC_FSSETXATTR],
        ),
    ];
    if cfg!(target_arch = "x86_64") {
        calls.push(("utime", 132, vec![]));
    }
    for (name, nr, args) in calls {
        assert_eq!(on(nr, &args), EPERM, "{name}");
        // The Vulkan build too: Landlock has no right for a file's mode, owner, times, attributes or flags.
        assert_eq!(
            verdict(&vulkan, &call(nr, &args)),
            EPERM,
            "{name} in the Vulkan build"
        );
    }
}

#[test]
fn the_vulkan_build_may_write_its_cache_but_not_change_any_files_metadata() {
    let vulkan = programs(OWN, Writes::Allowed).unwrap();
    let mut metadata = vec![
        libc::SYS_fchmod,
        libc::SYS_fchmodat,
        libc::SYS_fchown,
        libc::SYS_fchownat,
        libc::SYS_utimensat,
        libc::SYS_setxattr,
        libc::SYS_lsetxattr,
        libc::SYS_fsetxattr,
        libc::SYS_removexattr,
        libc::SYS_lremovexattr,
        libc::SYS_fremovexattr,
        452,
    ];
    #[cfg(target_arch = "x86_64")]
    metadata.extend([
        libc::SYS_chmod,
        libc::SYS_chown,
        libc::SYS_lchown,
        libc::SYS_utimes,
        libc::SYS_futimesat,
    ]);
    for nr in metadata {
        assert_eq!(verdict(&vulkan, &call(nr, &[])), EPERM, "call {nr}");
    }
    for nr in [
        libc::SYS_unlinkat,
        libc::SYS_mkdirat,
        libc::SYS_renameat2,
        libc::SYS_ftruncate,
    ] {
        assert_eq!(verdict(&vulkan, &call(nr, &[])), ALLOW, "call {nr}");
    }
}

#[test]
fn the_newer_calls_that_reach_out_are_refused_and_the_harmless_ones_allowed() {
    for (name, nr) in [
        ("process_madvise", 440),
        ("process_mrelease", 448),
        ("lsm_set_self_attr", 460),
        ("open_tree_attr", 467),
    ] {
        assert_eq!(on(nr, &[]), EPERM, "{name}");
    }
    // Reads, its own memory, its own futexes and Landlock (which the worker applies before the filter).
    for (name, nr) in [
        ("faccessat2", 439),
        ("epoll_pwait2", 441),
        ("landlock_restrict_self", 446),
        ("memfd_secret", 447),
        ("futex_waitv", 449),
        ("cachestat", 451),
        ("futex_wait", 455),
        ("statmount", 457),
        ("listmount", 458),
        ("lsm_get_self_attr", 459),
        ("mseal", 462),
        ("getxattrat", 464),
        ("listxattrat", 465),
        ("file_getattr", 468),
    ] {
        assert_eq!(on(nr, &[]), ALLOW, "{name}");
    }
}
