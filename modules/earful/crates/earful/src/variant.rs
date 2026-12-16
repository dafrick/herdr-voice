//! The build that runs (add-voice-dictation design 5 and 18, "CPU level"; add-repo-foundation design 5).
//!
//! A release tarball holds `earful`, the entry point, built for the x86-64 or aarch64 baseline CPU without Vulkan,
//! and next to it `libexec/earful-v3` (x86_64 only: ggml for x86-64-v3) and `libexec/earful-vulkan` (whisper.cpp's
//! Vulkan backend, which links `libvulkan.so.1`). When `earful serve` starts from such a folder it picks one
//! before any model loads and execs it with the same arguments:
//!
//! 1. `earful-vulkan`, when it starts in a child with `EARFUL_PROBE_VULKAN=1` and reports a Vulkan device (exit
//!    0 within [`PROBE_TIMEOUT`]). A missing loader stops the child before `main`, a broken driver crashes only
//!    the child.
//! 2. `earful-v3`, when the CPU has the features ggml was built for (AVX, AVX2, FMA, F16C, BMI2).
//! 3. Otherwise the entry point itself.
//!
//! Every other command runs in the entry point, and a build with no `libexec/` next to it (development builds,
//! and the variants themselves) never hands over.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

/// The variable that makes a build only check for a Vulkan device and exit: 0 when it found one.
pub const PROBE_ENV: &str = "EARFUL_PROBE_VULKAN";
/// How long the Vulkan probe may take before it counts as failed.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// The builds a release carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    /// The entry point: baseline CPU, no Vulkan.
    Baseline,
    /// ggml built for x86-64-v3.
    V3,
    /// whisper.cpp's Vulkan backend.
    Vulkan,
}

impl Variant {
    /// The file in `libexec/`, or `None` for the entry point.
    pub fn file_name(self) -> Option<&'static str> {
        match self {
            Variant::Baseline => None,
            Variant::V3 => Some("earful-v3"),
            Variant::Vulkan => Some("earful-vulkan"),
        }
    }
}

/// What the start-up choice looks at; tests pass fakes.
pub trait Host {
    /// Whether `libexec/<name>` exists.
    fn has(&self, variant: Variant) -> bool;
    /// Whether the CPU runs the x86-64-v3 build.
    fn cpu_v3(&self) -> bool;
    /// Whether the Vulkan build finds a device (only asked when it exists).
    fn vulkan_works(&self) -> bool;
}

/// The build to run on `host`.
pub fn choose(host: &impl Host) -> Variant {
    if host.has(Variant::Vulkan) && host.vulkan_works() {
        Variant::Vulkan
    } else if host.has(Variant::V3) && host.cpu_v3() {
        Variant::V3
    } else {
        Variant::Baseline
    }
}

/// Whether this CPU has the features the v3 build's ggml uses (`GGML_AVX`, `GGML_AVX2`, `GGML_FMA`,
/// `GGML_F16C`, `GGML_BMI2` in `.cargo/config.toml`).
pub fn cpu_has_v3() -> bool {
    #[cfg(target_arch = "x86_64")]
    {
        std::arch::is_x86_feature_detected!("avx")
            && std::arch::is_x86_feature_detected!("avx2")
            && std::arch::is_x86_feature_detected!("fma")
            && std::arch::is_x86_feature_detected!("f16c")
            && std::arch::is_x86_feature_detected!("bmi2")
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        false
    }
}

/// Runs `exe` with [`PROBE_ENV`] set and no input or output; true when it exits 0 within `timeout`. A child that
/// does not finish in time is killed.
pub fn probe(exe: &Path, timeout: Duration) -> bool {
    let Ok(mut child) = Command::new(exe)
        .env(PROBE_ENV, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if start.elapsed() < timeout => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// The real machine, with the builds in `libexec`.
pub struct Machine {
    /// The `libexec/` folder next to the entry point.
    pub libexec: PathBuf,
}

impl Machine {
    fn path(&self, variant: Variant) -> Option<PathBuf> {
        variant.file_name().map(|name| self.libexec.join(name))
    }
}

impl Host for Machine {
    fn has(&self, variant: Variant) -> bool {
        self.path(variant).is_some_and(|p| p.is_file())
    }
    fn cpu_v3(&self) -> bool {
        cpu_has_v3()
    }
    fn vulkan_works(&self) -> bool {
        self.path(Variant::Vulkan)
            .is_some_and(|p| probe(&p, PROBE_TIMEOUT))
    }
}

/// Whether `args` (without the program name) run `serve`: its first word that is not a flag.
pub fn is_serve(args: &[OsString]) -> bool {
    args.iter()
        .find(|a| !a.to_string_lossy().starts_with('-'))
        .is_some_and(|a| a == "serve")
}

/// Answers the Vulkan probe: exit 0 when whisper.cpp's Vulkan backend lists a device.
fn probe_main() -> ExitCode {
    #[cfg(feature = "vulkan")]
    {
        if whisper_rs::vulkan::list_devices().is_empty() {
            ExitCode::FAILURE
        } else {
            ExitCode::SUCCESS
        }
    }
    #[cfg(not(feature = "vulkan"))]
    {
        ExitCode::FAILURE
    }
}

/// Called first by `main`: answers the probe, or execs another build for `serve`. Returns `None` when this build
/// should go on and run the command itself.
pub fn start() -> Option<ExitCode> {
    if std::env::var_os(PROBE_ENV).is_some() {
        return Some(probe_main());
    }
    let mut args = std::env::args_os();
    let argv0 = args.next()?;
    let rest: Vec<OsString> = args.collect();
    if !is_serve(&rest) {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let machine = Machine {
        libexec: exe.parent()?.join("libexec"),
    };
    let target = machine.path(choose(&machine))?;
    exec(&target, argv0, &rest);
    // exec returned, so it failed: run here, on the baseline build.
    None
}

#[cfg(unix)]
fn exec(target: &Path, argv0: OsString, args: &[OsString]) {
    use std::os::unix::process::CommandExt;
    let err = Command::new(target).arg0(argv0).args(args).exec();
    eprintln!(
        "earful: cannot start {}: {err}; running on the CPU",
        target.display()
    );
}

#[cfg(not(unix))]
fn exec(_target: &Path, _argv0: OsString, _args: &[OsString]) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    struct Fake {
        v3: bool,
        vulkan: bool,
        cpu_v3: bool,
        vulkan_works: bool,
        probed: Cell<bool>,
    }

    impl Host for Fake {
        fn has(&self, variant: Variant) -> bool {
            match variant {
                Variant::Baseline => true,
                Variant::V3 => self.v3,
                Variant::Vulkan => self.vulkan,
            }
        }
        fn cpu_v3(&self) -> bool {
            self.cpu_v3
        }
        fn vulkan_works(&self) -> bool {
            self.probed.set(true);
            self.vulkan_works
        }
    }

    fn fake(v3: bool, vulkan: bool, cpu_v3: bool, vulkan_works: bool) -> Fake {
        Fake {
            v3,
            vulkan,
            cpu_v3,
            vulkan_works,
            probed: Cell::new(false),
        }
    }

    #[test]
    fn picks_vulkan_when_a_device_starts() {
        assert_eq!(choose(&fake(true, true, true, true)), Variant::Vulkan);
        assert_eq!(choose(&fake(true, true, false, true)), Variant::Vulkan);
    }

    #[test]
    fn picks_v3_on_a_cpu_with_avx2_when_vulkan_fails() {
        assert_eq!(choose(&fake(true, true, true, false)), Variant::V3);
        assert_eq!(choose(&fake(true, false, true, false)), Variant::V3);
    }

    #[test]
    fn picks_the_baseline_on_a_cpu_without_avx2() {
        assert_eq!(choose(&fake(true, true, false, false)), Variant::Baseline);
    }

    #[test]
    fn aarch64_has_no_v3_build() {
        assert_eq!(choose(&fake(false, true, true, false)), Variant::Baseline);
        assert_eq!(choose(&fake(false, true, true, true)), Variant::Vulkan);
    }

    #[test]
    fn development_builds_never_probe() {
        let host = fake(false, false, true, true);
        assert_eq!(choose(&host), Variant::Baseline);
        assert!(!host.probed.get());
    }

    #[test]
    fn hands_over_only_for_serve() {
        let args = |a: &[&str]| a.iter().map(OsString::from).collect::<Vec<_>>();
        assert!(is_serve(&args(&["serve"])));
        assert!(is_serve(&args(&["--json", "serve", "--detach"])));
        assert!(!is_serve(&args(&[])));
        assert!(!is_serve(&args(&["status"])));
        assert!(!is_serve(&args(&["service", "connect"])));
        assert!(!is_serve(&args(&["version", "serve"])));
    }

    #[cfg(unix)]
    mod probes {
        use super::super::*;
        use std::os::unix::fs::PermissionsExt;

        fn script(dir: &Path, body: &str) -> PathBuf {
            let path = dir.join("earful-vulkan");
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        fn dir(name: &str) -> PathBuf {
            let dir =
                std::env::temp_dir().join(format!("earful-variant-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            dir
        }

        #[test]
        fn a_device_passes() {
            let d = dir("ok");
            assert!(probe(
                &script(&d, &format!("[ \"${PROBE_ENV}\" = 1 ]")),
                PROBE_TIMEOUT
            ));
        }

        #[test]
        fn no_device_or_no_loader_fails() {
            let d = dir("fail");
            // ld.so exits 127 when libvulkan.so.1 is missing.
            assert!(!probe(&script(&d, "exit 127"), PROBE_TIMEOUT));
            assert!(!probe(&d.join("missing"), PROBE_TIMEOUT));
        }

        #[test]
        fn a_hanging_driver_fails_after_the_timeout() {
            let d = dir("hang");
            let start = Instant::now();
            assert!(!probe(
                &script(&d, "exec sleep 30"),
                Duration::from_millis(200)
            ));
            assert!(start.elapsed() < Duration::from_secs(5));
        }
    }
}
