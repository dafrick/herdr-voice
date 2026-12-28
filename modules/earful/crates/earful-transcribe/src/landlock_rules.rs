//! Landlock (isolate-speech-engine design 2 step 6, design 4), the CPU build's rules: read the models folder's files,
//! nothing else; TCP bind and connect denied from ABI 4, abstract sockets and signals outside the sandbox from ABI 6.
//! It comes after the other safe steps and before the system call filter, which leaves the Landlock calls allowed.
//!
//! The audit's conditions (`supply-chain/reviews/sandbox.md` section 6):
//!
//! - L1: `landlock::Erratum::current()` is never called (banned in `clippy.toml`);
//! - L2: what the worker reports comes from the [`RestrictionStatus`] the kernel's answer gave ([`achieved`]), not
//!   from `restrict_self()` returning `Ok`;
//! - L3: the rules it needs are built with [`PathFd::new`], whose error refuses to run, never skipped.

use std::path::Path;

use earful_engine_ipc::message::Confined;
use landlock::{
    ABI, Access, AccessFs, AccessNet, LandlockStatus, PathBeneath, PathFd, Ruleset, RulesetAttr,
    RulesetCreatedAttr, RulesetStatus, Scope,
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

/// What the kernel's answer says took effect (condition L2): nothing when the ruleset was not enforced, else the
/// lower of the ABI asked for and the one the kernel has, with the rules that ABI brings.
pub fn achieved(requested: ABI, ruleset: &RulesetStatus, landlock: &LandlockStatus) -> Achieved {
    let LandlockStatus::Available { effective_abi, .. } = landlock else {
        return Achieved::default();
    };
    let abi = requested.min(*effective_abi);
    if *ruleset == RulesetStatus::NotEnforced || AccessFs::from_all(abi).is_empty() {
        return Achieved::default();
    }
    let mut confined = vec![Confined::Reads];
    if !AccessNet::from_all(abi).is_empty() {
        confined.push(Confined::Network);
    }
    if !Scope::from_all(abi).is_empty() {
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
/// build), at most at `cap`. `threads` is this process's thread count, read from `/proc/self/task` before Landlock
/// closes `/proc`: Landlock confines only the calling thread and those it starts later, so with more than one it is
/// left out and reported absent (design 2 step 6). Each folder is opened first, whatever the kernel has, so a
/// missing one refuses to run everywhere. A kernel without Landlock is no error: the worker runs and reports it
/// (design 4).
pub fn apply(
    models: &Path,
    also_read: &[&Path],
    cap: Option<u32>,
    threads: std::io::Result<usize>,
) -> Result<Achieved, String> {
    let models = required(models, "its models folder")?;
    let also: Vec<PathFd> = also_read
        .iter()
        .map(|folder| required(folder, "a folder it reads"))
        .collect::<Result<_, _>>()?;
    let Some(abi) = requested(cap) else {
        return Ok(Achieved::default());
    };
    if !matches!(threads, Ok(1)) {
        return Ok(Achieved::default());
    }
    let refused = |e: landlock::RulesetError| format!("it cannot apply Landlock: {e}");
    let mut ruleset = Ruleset::default()
        .handle_access(AccessFs::from_all(abi))
        .map_err(refused)?;
    // The crate refuses an empty set, so these only from the ABI that has them (design 4a).
    if !AccessNet::from_all(abi).is_empty() {
        ruleset = ruleset
            .handle_access(AccessNet::from_all(abi))
            .map_err(refused)?;
    }
    if !Scope::from_all(abi).is_empty() {
        ruleset = ruleset.scope(Scope::from_all(abi)).map_err(refused)?;
    }
    let mut created = ruleset.create().map_err(refused)?;
    for folder in std::iter::once(models).chain(also) {
        created = created
            .add_rule(PathBeneath::new(folder, AccessFs::ReadFile))
            .map_err(refused)?;
    }
    let status = created.restrict_self().map_err(refused)?;
    Ok(achieved(abi, &status.ruleset, &status.landlock))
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
                achieved(asked, &ruleset, &landlock),
                Achieved { abi, confined },
                "{asked:?} {ruleset:?} {landlock:?}"
            );
        }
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
            let error =
                apply(Path::new("/nonexistent/earful-models"), &[], cap, Ok(1)).unwrap_err();
            assert!(error.contains("/nonexistent/earful-models"), "{error}");
        }
    }

    #[test]
    fn more_than_one_thread_leaves_landlock_out() {
        // Not applied, so this test's process stays unconfined.
        for threads in [Ok(2), Err(std::io::Error::other("no /proc"))] {
            assert_eq!(
                apply(Path::new("/"), &[], None, threads),
                Ok(Achieved::default())
            );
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
