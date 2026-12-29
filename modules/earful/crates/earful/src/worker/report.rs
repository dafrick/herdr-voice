//! The worker in `earful version --json` (isolate-speech-engine design 13, 10a; task 4.5): every worker build this
//! install has, pinned as `serve` pins them ([`super::pin`]), each run in its report-only mode (`--report`), which
//! confines itself, prints the `ready` it would send and exits before it reads its stdin. A missing, changed or
//! unlisted build, or a CPU build that does not report this version, is a broken install; the Vulkan build that
//! cannot start here (no GPU, no Vulkan loader) is `unavailable`, as it is no failure of the install.

use std::ffi::OsString;
use std::io::Read;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use earful_engine_ipc::FromWorker;
use earful_engine_ipc::message::{IPC_VERSION, Ready};
use serde_json::{Value, json};

use super::pin::{Opened, Pinned};
use crate::variant::Variant;

/// How long one build has to report: it answers within milliseconds, unless the machine is slow to start it.
const WITHIN: Duration = super::READY_WITHIN;

/// The most of its stdout and stderr kept: a `ready` is far smaller.
const KEEP: u64 = 64 * 1024;

/// What one build said, run with `--report`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Its `ready`.
    Ready(Ready),
    /// The Vulkan build that cannot start on this machine, and why.
    Unavailable(String),
}

/// Why `version --json` cannot report the worker (design 10a, #234 review): each has its own code and advice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Problem {
    /// The install is not the release's: no worker, a list or hash problem, a build that cannot be started, or one
    /// of another version or protocol, or that answers with something else than its report. Reinstalling helps.
    Broken(String),
    /// The listed build refuses to run on this machine (seccomp or Landlock missing, a CPU it cannot use, a hang):
    /// reinstalling does not help.
    Unavailable(String),
    /// `/proc` is not mounted, so the builds cannot be checked or started as the files hashed.
    NoProc,
}

/// Whether `fd_folder` (`/proc/self/fd`) is there: the pinned builds run as `/proc/self/fd/<n>`.
fn needs_proc(fd_folder: &Path) -> Result<(), Problem> {
    if fd_folder.is_dir() {
        Ok(())
    } else {
        Err(Problem::NoProc)
    }
}

/// Reads one build's report: its exit status, stdout and stderr. `version` is the one it must report. A report of
/// another version or protocol, or that is not a `ready`, is [`Problem::Broken`]; a CPU build that does not report
/// is [`Problem::Unavailable`]; the Vulkan build that does not is [`Outcome::Unavailable`], with its refusal.
pub fn outcome(
    variant: Variant,
    status: Option<ExitStatus>,
    stdout: &[u8],
    stderr: &[u8],
    version: &str,
) -> Result<Outcome, Problem> {
    // Whether it said, in its own words, that it cannot run on this machine; else why it did not report.
    let (here, why) = match status {
        None => (
            false,
            format!("it does not report within {} seconds", WITHIN.as_secs()),
        ),
        Some(status) if status.success() => {
            let line = stdout.strip_suffix(b"\n").unwrap_or(stdout);
            let broken = |why: String| Err(Problem::Broken(why));
            return match FromWorker::parse(line) {
                Ok(FromWorker::Ready(ready)) if ready.version != version => broken(format!(
                    "it reports version {}, not {version}",
                    ready.version
                )),
                Ok(FromWorker::Ready(ready)) if ready.ipc != IPC_VERSION => broken(format!(
                    "it speaks protocol {}, not {IPC_VERSION}",
                    ready.ipc
                )),
                Ok(FromWorker::Ready(ready)) => Ok(Outcome::Ready(ready)),
                Ok(_) => broken("its report is not a ready".to_owned()),
                Err(e) => broken(format!("its report is not a ready ({e})")),
            };
        }
        Some(status) => {
            let said = String::from_utf8_lossy(stderr);
            let last = said
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("");
            stopped(status, last)
        }
    };
    match variant {
        Variant::Vulkan => Ok(Outcome::Unavailable(why)),
        _ if here => Err(Problem::Unavailable(why)),
        _ => Err(Problem::Broken(why)),
    }
}

/// Why a worker that ended with `status` did not report or send `ready`, from its last stderr line `last`, and
/// whether that says it cannot run on this machine: its own refusal line (earful-transcribe's `refused`) or `SIGILL`
/// (an instruction this CPU does not have). `version --json` and `serve` judge by this one rule (#234, #236 reviews).
pub(crate) fn stopped(status: ExitStatus, last: &str) -> (bool, String) {
    if status.signal() == Some(SIGILL) {
        return (
            true,
            "it ends by SIGILL, an instruction this CPU does not have".to_owned(),
        );
    }
    let last = last.trim();
    let refusal = last.starts_with(REFUSAL);
    let said = last.strip_prefix("earful-transcribe: ").unwrap_or(last);
    let how = match status.code() {
        Some(code) => format!("it exits {code}"),
        None => "it ends by a signal".to_owned(),
    };
    let why = if said.is_empty() {
        how
    } else {
        format!("{how}: {said}")
    };
    (refusal, why)
}

/// How the worker begins the line that says it refuses to run on this machine.
const REFUSAL: &str = "earful-transcribe: refusing to run: ";

/// The signal of an instruction the CPU does not have.
const SIGILL: i32 = 4;

/// Why `file` could not be started: a system that will not execute it (a `noexec` mount, no execute permission) is
/// one it cannot run on; anything else is a broken install.
pub(crate) fn start_problem(file: &str, e: &std::io::Error) -> Problem {
    if e.kind() == std::io::ErrorKind::PermissionDenied {
        Problem::Unavailable(format!(
            "this system will not run {file} ({e}): its folder may be on a noexec mount, or the file has lost its \
             execute permission"
        ))
    } else {
        Problem::Broken(format!("cannot start {file} ({e})"))
    }
}

/// Runs `build` with `--report`: what [`outcome`] reads, with `None` for a build killed past [`WITHIN`].
fn run(
    build: &Opened,
    models: &Path,
    args: &[OsString],
    env: &[(OsString, OsString)],
) -> std::io::Result<(Option<ExitStatus>, Vec<u8>, Vec<u8>)> {
    let mut child = Command::new(build.exec_path())
        .arg("--service-pid")
        .arg(std::process::id().to_string())
        .arg("--models")
        .arg(models)
        .args(args)
        .arg("--report")
        .env_clear()
        .envs(env.iter().map(|(n, v)| (n, v)))
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let keep = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut out = Vec::new();
            if let Some(pipe) = pipe {
                let _ = pipe.take(KEEP).read_to_end(&mut out);
            }
            out
        })
    };
    let stdout = keep(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let stderr = keep(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let deadline = Instant::now() + WITHIN;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    Ok((
        status,
        stdout.join().unwrap_or_default(),
        stderr.join().unwrap_or_default(),
    ))
}

/// `worker` for `earful version --json`: each build of `pinned` with its report, under the variant name
/// `EARFUL_VARIANT` uses, and `chosen_cpu`, the CPU build `serve` would run. The models folder is created first,
/// since the worker refuses to run without it; the Vulkan build gets a shader cache folder of its own for the
/// report, so a running service's cache is not touched. `Err` names the file.
pub fn worker(
    pinned: &Pinned,
    chosen_cpu: Variant,
    models: &Path,
    version: &str,
    service_env: impl Fn(&str) -> Option<OsString>,
) -> Result<Value, Problem> {
    std::fs::create_dir_all(models).map_err(|e| {
        Problem::Unavailable(format!(
            "cannot create the models folder {} ({e})",
            models.display()
        ))
    })?;
    let mut builds = serde_json::Map::new();
    for variant in [Variant::Baseline, Variant::V3, Variant::Vulkan] {
        let Some(build) = pinned.build(variant) else {
            continue;
        };
        let file = build.path().display().to_string();
        let shader_cache = match variant {
            Variant::Vulkan => Some(
                tempfile::Builder::new()
                    .prefix("earful-report-")
                    .tempdir()
                    .map_err(|e| {
                        Problem::Unavailable(format!(
                            "cannot make a folder for {file}'s report ({e})"
                        ))
                    })?,
            ),
            _ => None,
        };
        let (args, env): (Vec<OsString>, _) = match &shader_cache {
            Some(folder) => (
                vec!["--shader-cache".into(), folder.path().into()],
                super::vulkan::environment(&service_env, folder.path()),
            ),
            None => (vec![], vec![]),
        };
        let (status, stdout, stderr) =
            run(build, models, &args, &env).map_err(|e| start_problem(&file, &e))?;
        let entry =
            match outcome(variant, status, &stdout, &stderr, version).map_err(|p| match p {
                Problem::Broken(why) => Problem::Broken(format!("{file} does not report: {why}")),
                Problem::Unavailable(why) => Problem::Unavailable(format!("{file}: {why}")),
                Problem::NoProc => Problem::NoProc,
            })? {
                Outcome::Ready(ready) => json!({
                    "file": file,
                    "version": ready.version,
                    "cpu_features": ready.cpu_features,
                    "devices": ready.devices,
                    "sandbox": ready.sandbox,
                }),
                Outcome::Unavailable(why) => json!({"file": file, "unavailable": why}),
            };
        builds.insert(variant.name().to_owned(), entry);
    }
    Ok(json!({
        "pinned": pinned.pinned(),
        "chosen_cpu": chosen_cpu.name(),
        "builds": builds,
    }))
}

/// `worker` for `earful version --json` on this machine ([`worker`]), with the models folder `models`: the builds
/// of the `earful` that runs, pinned as `serve` pins them, and the CPU build `serve` would choose (`EARFUL_VARIANT`,
/// `backend`, this CPU). In test mode, the build [`crate::session::testmode::WORKER_VAR`] names instead, unpinned.
pub fn for_version(models: &Path) -> Result<Value, Problem> {
    for_version_in(models, Path::new("/proc/self/fd"))
}

/// [`for_version`], with `fd_folder` for `/proc/self/fd`, which must be there before anything is looked at.
fn for_version_in(models: &Path, fd_folder: &Path) -> Result<Value, Problem> {
    needs_proc(fd_folder)?;
    let version = env!("CARGO_PKG_VERSION");
    let service_env = |name: &str| std::env::var_os(name);
    #[cfg(feature = "test-mode")]
    if let Some(path) = std::env::var_os(crate::session::testmode::WORKER_VAR) {
        let pinned = super::pin::unpinned(Path::new(&path)).map_err(Problem::Broken)?;
        return worker(&pinned, Variant::Baseline, models, version, service_env);
    }
    let exe = std::env::current_exe()
        .map_err(|e| Problem::Broken(format!("cannot find this executable ({e})")))?;
    let installed = super::installed(&exe).map_err(Problem::Broken)?;
    let pinned = super::pin::pin(&installed).map_err(Problem::Broken)?;
    let forced = std::env::var(crate::variant::OVERRIDE_ENV)
        .ok()
        .and_then(|v| Variant::parse(&v));
    let plan = super::choice::plan(
        &super::choice::Machine(&installed),
        forced,
        crate::variant::configured_backend(),
    );
    worker(&pinned, plan.cpu, models, version, service_env)
}

/// The models folder `version` gives the worker: `$XDG_DATA_HOME/earful/models`, or under `~/.local/share`.
pub fn models_folder() -> Option<PathBuf> {
    let absolute = |name: &str| {
        let path = PathBuf::from(std::env::var_os(name)?);
        path.is_absolute().then_some(path)
    };
    absolute("XDG_DATA_HOME")
        .or_else(|| absolute("HOME").map(|home| home.join(".local").join("share")))
        .map(|data| data.join("earful").join("models"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use earful_engine_ipc::message::{Confined, Sandbox};
    use std::os::unix::process::ExitStatusExt;

    fn exit(code: i32) -> Option<ExitStatus> {
        Some(ExitStatus::from_raw(code << 8))
    }

    fn ready(version: &str) -> Vec<u8> {
        ready_ipc(version, IPC_VERSION)
    }

    fn ready_ipc(version: &str, ipc: u32) -> Vec<u8> {
        let mut body = FromWorker::Ready(Ready {
            version: version.into(),
            ipc,
            devices: vec![],
            cpu_features: vec!["AVX2".into()],
            sandbox: Sandbox {
                confined: vec![Confined::Descriptors],
                landlock_abi: Some(6),
            },
        })
        .to_body();
        body.push(b'\n');
        body
    }

    #[test]
    fn a_build_that_reports_this_version_is_ready() {
        let out = outcome(Variant::Baseline, exit(0), &ready("0.1.0"), b"", "0.1.0").unwrap();
        assert!(matches!(out, Outcome::Ready(r) if r.version == "0.1.0"));
    }

    #[test]
    fn a_build_of_another_version_or_protocol_is_a_broken_install_also_the_vulkan_one() {
        for variant in [Variant::Baseline, Variant::V3, Variant::Vulkan] {
            assert_eq!(
                outcome(variant, exit(0), &ready("0.0.9"), b"", "0.1.0"),
                Err(Problem::Broken(
                    "it reports version 0.0.9, not 0.1.0".to_owned()
                ))
            );
            assert_eq!(
                outcome(
                    variant,
                    exit(0),
                    &ready_ipc("0.1.0", IPC_VERSION + 1),
                    b"",
                    "0.1.0"
                ),
                Err(Problem::Broken(format!(
                    "it speaks protocol {}, not {IPC_VERSION}",
                    IPC_VERSION + 1
                )))
            );
        }
    }

    #[test]
    fn only_the_workers_own_refusal_or_sigill_means_it_cannot_run_here_and_anything_else_is_broken()
    {
        // The worker's own words: it refuses to run on this machine; reinstalling cannot help (#234 review).
        let refused = b"earful-transcribe: refusing to run: seccomp is missing\n";
        assert_eq!(
            outcome(Variant::Baseline, exit(1), b"", refused, "0.1.0"),
            Err(Problem::Unavailable(
                "it exits 1: refusing to run: seccomp is missing".to_owned()
            ))
        );
        // SIGILL: an instruction this CPU does not have.
        assert_eq!(
            outcome(
                Variant::V3,
                Some(ExitStatus::from_raw(4)),
                b"",
                b"",
                "0.1.0"
            ),
            Err(Problem::Unavailable(
                "it ends by SIGILL, an instruction this CPU does not have".to_owned()
            ))
        );
        // Anything else is not the listed worker behaving as one: a broken install.
        let other = b"earful-transcribe: refusing to run: seccomp is missing\nsomething else\n";
        for (status, stderr, why) in [
            (exit(1), &b"nope\n"[..], "it exits 1: nope"),
            (exit(1), &other[..], "it exits 1: something else"),
            (exit(2), &b""[..], "it exits 2"),
            (
                Some(ExitStatus::from_raw(9)),
                &b""[..],
                "it ends by a signal",
            ),
            (None, &b""[..], "it does not report within 30 seconds"),
        ] {
            assert_eq!(
                outcome(Variant::Baseline, status, b"", stderr, "0.1.0"),
                Err(Problem::Broken(why.to_owned()))
            );
        }
        assert!(
            outcome(
                Variant::Baseline,
                exit(0),
                b"{\"type\":\"nope\"}\n",
                b"",
                "0.1.0"
            )
            .is_err_and(|p| matches!(p, Problem::Broken(why) if why.starts_with("its report is not a ready")))
        );
    }

    #[test]
    fn a_build_this_system_will_not_execute_cannot_run_here_and_one_that_is_not_there_is_broken() {
        let file = "/x/earful-transcribe";
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert!(matches!(
            start_problem(file, &denied),
            Problem::Unavailable(why) if why.starts_with("this system will not run /x/earful-transcribe")
                && why.contains("noexec")
        ));
        let missing = std::io::Error::from(std::io::ErrorKind::NotFound);
        assert!(matches!(
            start_problem(file, &missing),
            Problem::Broken(why) if why.starts_with("cannot start /x/earful-transcribe")
        ));
    }

    #[test]
    fn version_says_so_without_proc_before_it_looks_at_any_build() {
        let dir = crate::scratch::Scratch::new("earful-report-version-no-proc");
        assert_eq!(
            for_version_in(&dir.join("models"), &dir.join("proc/self/fd")),
            Err(Problem::NoProc)
        );
        assert!(!dir.join("models").exists(), "nothing was done first");
    }

    #[test]
    fn without_proc_the_builds_cannot_be_checked_which_is_said_as_such() {
        let dir = crate::scratch::Scratch::new("earful-report-no-proc");
        assert_eq!(needs_proc(&dir.join("self/fd")), Err(Problem::NoProc));
        assert_eq!(needs_proc(&dir), Ok(()));
        assert_eq!(needs_proc(Path::new("/proc/self/fd")), Ok(()));
    }

    #[test]
    fn the_vulkan_build_that_cannot_start_here_is_unavailable() {
        let none = b"earful-transcribe: refusing to run: it finds no GPU render node in /dev/dri\n";
        assert_eq!(
            outcome(Variant::Vulkan, exit(1), b"", none, "0.1.0"),
            Ok(Outcome::Unavailable(
                "it exits 1: refusing to run: it finds no GPU render node in /dev/dri".to_owned()
            ))
        );
        let loader =
            b"earful-transcribe-vulkan: error while loading shared libraries: libvulkan.so.1\n";
        assert!(matches!(
            outcome(Variant::Vulkan, exit(127), b"", loader, "0.1.0"),
            Ok(Outcome::Unavailable(why)) if why.contains("libvulkan.so.1")
        ));
    }
}
