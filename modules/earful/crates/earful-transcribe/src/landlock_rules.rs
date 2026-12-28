//! Landlock (isolate-speech-engine design 2 step 6, design 4). The CPU build's rules: read the models folder's files,
//! nothing else. The Vulkan build adds the rows of [`crate::gpu::rows`]: what the loader and the driver read, the
//! render nodes and the shader cache folder. TCP bind and connect denied from ABI 4, abstract sockets and signals
//! outside the sandbox from ABI 6.
//! It comes after the other safe steps and before the system call filter, which leaves the Landlock calls allowed.
//!
//! The audit's conditions (`supply-chain/reviews/sandbox.md` section 6):
//!
//! - L1: `landlock::Erratum::current()` is never called (banned in `clippy.toml`);
//! - L2: what the worker reports comes from the [`RestrictionStatus`] the kernel's answer gave ([`achieved`]), not
//!   from `restrict_self()` returning `Ok`;
//! - L3: the rules it needs (the models folder, the Vulkan build's render nodes and shader cache) are built with
//!   [`PathFd::new`], whose error refuses to run, never skipped; only optional rows are left out when missing.

use std::path::Path;

use earful_engine_ipc::message::Confined;

pub use crate::gpu::Row;
use landlock::{
    ABI, Access, AccessFs, AccessNet, BitFlags, LandlockStatus, PathBeneath, PathFd, Ruleset,
    RulesetAttr, RulesetCreatedAttr, RulesetStatus, Scope,
};

/// The newest ABI the worker asks for. The rights above 7 (UDP, connecting to a Unix socket by path) only refuse
/// more, and the worker needs none of them.
const NEWEST: ABI = ABI::V10;

/// What took effect: the ABI applied, and the [`Confined`] entries it brings, or none.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Achieved {
    pub abi: Option<u32>,
    pub confined: Vec<Confined>,
}

/// The ABI asked for: the newest, or at most `cap` (a test-only switch, design 4); `None` for none at all.
pub fn requested(cap: Option<u32>) -> Option<ABI> {
    let abi = match cap {
        None => NEWEST,
        Some(cap) => ABI::from(i32::try_from(cap).unwrap_or(i32::MAX)).min(NEWEST),
    };
    (abi != ABI::Unsupported).then_some(abi)
}

/// The number of a known ABI.
fn number(abi: ABI) -> u32 {
    (1..=10u32)
        .find(|&n| ABI::from(n as i32) == abi)
        .unwrap_or(0)
}

/// The rights the ruleset was built to handle, recorded as it is built.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Handled {
    pub fs: BitFlags<AccessFs>,
    pub net: BitFlags<AccessNet>,
    pub scope: BitFlags<Scope>,
}

impl Handled {
    /// Everything an ABI has, as [`apply`] asks for it.
    pub fn all_of(abi: ABI) -> Handled {
        Handled {
            fs: AccessFs::from_all(abi),
            net: AccessNet::from_all(abi),
            scope: Scope::from_all(abi),
        }
    }
}

/// What the kernel's answer says took effect (condition L2): nothing when the ruleset was not enforced, else the
/// lower of the ABI asked for and the one the kernel has, with each kind of rule that was handled and that ABI has.
pub fn achieved(
    requested: ABI,
    handled: &Handled,
    ruleset: &RulesetStatus,
    landlock: &LandlockStatus,
) -> Achieved {
    let LandlockStatus::Available { effective_abi, .. } = landlock else {
        return Achieved::default();
    };
    let abi = requested.min(*effective_abi);
    if *ruleset == RulesetStatus::NotEnforced
        || !(handled.fs & AccessFs::from_all(abi)).contains(AccessFs::ReadFile)
    {
        return Achieved::default();
    }
    let mut confined = vec![Confined::Reads];
    if !(handled.net & AccessNet::from_all(abi)).is_empty() {
        confined.push(Confined::Network);
    }
    if !(handled.scope & Scope::from_all(abi)).is_empty() {
        confined.push(Confined::Scope);
    }
    Achieved {
        abi: Some(number(abi)),
        confined,
    }
}

/// A folder the worker must read, opened for its rule; an error names it (condition L3).
fn required(folder: &Path, what: &str) -> Result<PathFd, String> {
    PathFd::new(folder).map_err(|e| format!("it cannot open {what} {}: {e}", folder.display()))
}

/// Applies the rules: read files beneath `models` and each of `also_read` (the test script's folder in a test-mode
/// build), and `rows` (the Vulkan build's), at most at `cap`. `threads` is this process's thread count, read from `/proc/self/task` before Landlock
/// closes `/proc`: Landlock confines only the calling thread and those it starts later, so with more than one it is
/// left out and reported absent (design 2 step 6). Each folder is opened first, whatever the kernel has, so a
/// missing one refuses to run everywhere. A kernel without Landlock is no error: the worker runs and reports it
/// (design 4).
pub fn apply(
    models: &Path,
    also_read: &[&Path],
    rows: &[Row],
    cap: Option<u32>,
    threads: std::io::Result<usize>,
) -> Result<Achieved, String> {
    let models = required(models, "its models folder")?;
    let also: Vec<PathFd> = also_read
        .iter()
        .map(|folder| required(folder, "a folder it reads"))
        .collect::<Result<_, _>>()?;
    let mut opened: Vec<(PathFd, BitFlags<AccessFs>)> = Vec::new();
    for row in rows {
        if row.required {
            opened.push((required(&row.path, "what it needs")?, row.access));
        } else if let Ok(fd) = PathFd::new(&row.path) {
            opened.push((fd, row.access));
        }
    }
    let Some(abi) = requested(cap) else {
        return Ok(Achieved::default());
    };
    if !matches!(threads, Ok(1)) {
        return Ok(Achieved::default());
    }
    let refused = |e: landlock::RulesetError| format!("it cannot apply Landlock: {e}");
    let wanted = Handled::all_of(abi);
    let mut handled = Handled::default();
    let mut ruleset = Ruleset::default()
        .handle_access(wanted.fs)
        .map_err(refused)?;
    handled.fs = wanted.fs;
    // The crate refuses an empty set, so these only from the ABI that has them (design 4a).
    if !wanted.net.is_empty() {
        ruleset = ruleset.handle_access(wanted.net).map_err(refused)?;
        handled.net = wanted.net;
    }
    if !wanted.scope.is_empty() {
        ruleset = ruleset.scope(wanted.scope).map_err(refused)?;
        handled.scope = wanted.scope;
    }
    let mut created = ruleset.create().map_err(refused)?;
    for folder in std::iter::once(models).chain(also) {
        created = created
            .add_rule(PathBeneath::new(folder, AccessFs::ReadFile))
            .map_err(refused)?;
    }
    // A right newer than the ABI (a render node's `IoctlDev` before ABI 5) is not handled there, so the kernel
    // does not restrict it either; the crate refuses a rule that names it.
    for (fd, access) in opened {
        created = created
            .add_rule(PathBeneath::new(fd, access & wanted.fs))
            .map_err(refused)?;
    }
    let status = created.restrict_self().map_err(refused)?;
    Ok(achieved(abi, &handled, &status.ruleset, &status.landlock))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn available(abi: ABI) -> LandlockStatus {
        LandlockStatus::Available {
            effective_abi: abi,
            kernel_abi: None,
        }
    }

    #[test]
    fn the_report_is_what_the_kernel_enforced() {
        use Confined::{Network, Reads, Scope};
        let all = vec![Reads, Network, Scope];
        let cases = [
            // On agentbox's ABI 7, asking for the newest gives 7, partly enforced.
            (
                NEWEST,
                RulesetStatus::PartiallyEnforced,
                available(ABI::V7),
                Some(7),
                all.clone(),
            ),
            (
                ABI::V1,
                RulesetStatus::FullyEnforced,
                available(ABI::V7),
                Some(1),
                vec![Reads],
            ),
            (
                ABI::V3,
                RulesetStatus::FullyEnforced,
                available(ABI::V7),
                Some(3),
                vec![Reads],
            ),
            (
                ABI::V4,
                RulesetStatus::FullyEnforced,
                available(ABI::V4),
                Some(4),
                vec![Reads, Network],
            ),
            // An older kernel: the lower ABI.
            (
                NEWEST,
                RulesetStatus::PartiallyEnforced,
                available(ABI::V2),
                Some(2),
                vec![Reads],
            ),
            // Not enforced, or no Landlock: nothing, whatever the ABI says.
            (
                NEWEST,
                RulesetStatus::NotEnforced,
                available(ABI::V7),
                None,
                vec![],
            ),
            (
                NEWEST,
                RulesetStatus::NotEnforced,
                LandlockStatus::NotImplemented,
                None,
                vec![],
            ),
            (
                NEWEST,
                RulesetStatus::NotEnforced,
                LandlockStatus::NotEnabled,
                None,
                vec![],
            ),
            (
                NEWEST,
                RulesetStatus::PartiallyEnforced,
                available(ABI::Unsupported),
                None,
                vec![],
            ),
        ];
        for (asked, ruleset, landlock, abi, confined) in cases {
            assert_eq!(
                achieved(asked, &Handled::all_of(asked), &ruleset, &landlock),
                Achieved { abi, confined },
                "{asked:?} {ruleset:?} {landlock:?}"
            );
        }
    }

    #[test]
    fn a_kind_of_rule_not_handled_is_not_reported() {
        let mut handled = Handled::all_of(NEWEST);
        handled.net = BitFlags::EMPTY;
        handled.scope = BitFlags::EMPTY;
        let status = (RulesetStatus::PartiallyEnforced, available(ABI::V7));
        assert_eq!(
            achieved(NEWEST, &handled, &status.0, &status.1),
            Achieved {
                abi: Some(7),
                confined: vec![Confined::Reads]
            }
        );
        handled.fs = AccessFs::from_write(NEWEST);
        assert_eq!(
            achieved(NEWEST, &handled, &status.0, &status.1),
            Achieved::default(),
            "no file rules, no Landlock to speak of"
        );
    }

    #[test]
    fn the_cap_limits_the_abi_asked_for() {
        assert_eq!(requested(None), Some(NEWEST));
        assert_eq!(requested(Some(0)), None);
        assert_eq!(requested(Some(1)), Some(ABI::V1));
        assert_eq!(requested(Some(3)), Some(ABI::V3));
        assert_eq!(requested(Some(99)), Some(NEWEST));
        assert_eq!(number(ABI::V7), 7);
        assert_eq!(number(NEWEST), 10);
    }

    #[test]
    fn a_folder_it_needs_and_cannot_open_refuses_to_run() {
        for cap in [None, Some(0)] {
            let error = apply(
                Path::new("/nonexistent/earful-models"),
                &[],
                &[],
                cap,
                Ok(1),
            )
            .unwrap_err();
            assert!(error.contains("/nonexistent/earful-models"), "{error}");
        }
    }

    #[test]
    fn a_required_row_it_cannot_open_refuses_to_run_and_an_optional_one_is_left_out() {
        let row = |path: &str, required| Row {
            path: path.into(),
            access: AccessFs::ReadFile.into(),
            required,
        };
        let error = apply(
            Path::new("/"),
            &[],
            &[row("/nonexistent/renderD128", true)],
            Some(0),
            Ok(1),
        )
        .unwrap_err();
        assert!(error.contains("/nonexistent/renderD128"), "{error}");
        // Not applied (more than one thread), so this test's process stays unconfined.
        assert_eq!(
            apply(
                Path::new("/"),
                &[],
                &[row("/nonexistent/drirc", false)],
                None,
                Ok(2)
            ),
            Ok(Achieved::default())
        );
    }

    #[test]
    fn a_row_with_rights_newer_than_the_abi_applies_with_what_the_abi_has() {
        // A render node's `IoctlDev` is ABI 5's: on an older kernel the row gives what that ABI handles.
        let node = Row {
            path: std::env::temp_dir(),
            access: AccessFs::ReadFile | AccessFs::WriteFile | AccessFs::IoctlDev,
            required: true,
        };
        for cap in [1, 3, 4] {
            let node = node.clone();
            let achieved = std::thread::spawn(move || {
                apply(&std::env::temp_dir(), &[], &[node], Some(cap), Ok(1))
            })
            .join()
            .unwrap();
            assert!(achieved.is_ok(), "ABI {cap}: {achieved:?}");
        }
    }

    #[test]
    fn more_than_one_thread_leaves_landlock_out() {
        // Not applied, so this test's process stays unconfined.
        for threads in [Ok(2), Err(std::io::Error::other("no /proc"))] {
            assert_eq!(
                apply(Path::new("/"), &[], &[], None, threads),
                Ok(Achieved::default())
            );
        }
    }

    /// What a thread sees after it applies the rules at `cap`: the report, then a TCP bind, a connect to an abstract
    /// socket this test's other threads listen on, and a signal to this test's parent, each outside its domain.
    fn observed_in_a_thread(cap: Option<u32>) -> (Achieved, [Option<i32>; 3]) {
        use std::os::linux::net::SocketAddrExt;
        use std::os::unix::net::{SocketAddr, UnixListener, UnixStream};
        let name = format!("earful-landlock-test-{}-{cap:?}", std::process::id());
        let address = SocketAddr::from_abstract_name(name.as_bytes()).unwrap();
        let _listener = UnixListener::bind_addr(&address).unwrap();
        // Landlock confines the calling thread only, so the test's other threads stay free.
        std::thread::spawn(move || {
            let achieved = apply(&std::env::temp_dir(), &[], &[], cap, Ok(1)).unwrap();
            let errno = |r: std::io::Result<()>| r.err().map(|e| e.raw_os_error().unwrap());
            let bind = errno(std::net::TcpListener::bind("127.0.0.1:0").map(drop));
            let connect = errno(UnixStream::connect_addr(&address).map(drop));
            let signal = errno(
                rustix::process::test_kill_process(rustix::process::getppid().unwrap())
                    .map_err(|e| std::io::Error::from_raw_os_error(e.raw_os_error())),
            );
            (achieved, [bind, connect, signal])
        })
        .join()
        .unwrap()
    }

    #[test]
    fn the_network_and_scope_rules_take_effect_as_reported() {
        for cap in [None, Some(3), Some(4), Some(6)] {
            let (achieved, [bind, connect, signal]) = observed_in_a_thread(cap);
            let network = achieved.confined.contains(&Confined::Network);
            let scope = achieved.confined.contains(&Confined::Scope);
            assert_eq!(
                bind,
                network.then_some(libc::EACCES),
                "bind at {cap:?}: {achieved:?}"
            );
            assert_eq!(
                connect,
                scope.then_some(libc::EPERM),
                "connect at {cap:?}: {achieved:?}"
            );
            assert_eq!(
                signal,
                scope.then_some(libc::EPERM),
                "signal at {cap:?}: {achieved:?}"
            );
            // What each cap must give on a kernel with that ABI (agentbox and CI have 6 or more).
            if let Some(abi) = achieved.abi {
                assert_eq!(network, abi >= 4, "{achieved:?}");
                assert_eq!(scope, abi >= 6, "{achieved:?}");
            }
        }
    }

    #[test]
    fn erratum_current_is_banned() {
        // Condition L1: unsound on kernels that report an erratum 0.4.8 does not know, agentbox's included.
        let config =
            std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/clippy.toml")).unwrap();
        assert!(
            config.contains(r#"path = "landlock::Erratum::current""#),
            "{config}"
        );
    }
}
