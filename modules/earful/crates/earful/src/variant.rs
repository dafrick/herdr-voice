//! The build that runs (add-voice-dictation design 5 and 18, "CPU level"; add-repo-foundation design 5).
//!
//! A release tarball holds `earful`, the entry point, built for the x86-64 or aarch64 baseline CPU without Vulkan,
//! and next to it `libexec/earful-v3` (x86_64 only: ggml for x86-64-v3) and `libexec/earful-vulkan` (the engine's
//! Vulkan backend, which links `libvulkan.so.1`). When `earful serve` starts from such a folder it picks one
//! before any model loads and execs it with the same arguments:
//!
//! 1. `earful-vulkan`, when it starts in a child with `EARFUL_PROBE_VULKAN=1` and reports a Vulkan device (exit
//!    0 within [`PROBE_TIMEOUT`]). A missing loader stops the child before `main`, a broken driver crashes only
//!    the child.
//! 2. `earful-v3`, when the CPU has the features ggml was built for (AVX, AVX2, FMA, F16C, BMI2).
//! 3. Otherwise the entry point itself.
//!
//! `backend` in `config.toml` (add-backend-setting design 2) changes the choice: `cpu` skips step 1, `gpu` warns
//! when step 1 fails, `auto` is the list as it stands. It is read here, before the service runs, so a change applies
//! when the service next starts. `EARFUL_VARIANT=cpu|v3|vulkan` skips the choice and the setting and runs that build,
//! for troubleshooting (a GPU that lists fine but fails in inference, say). The choice and its reason are logged on
//! stderr when `serve` starts.
//!
//! Every other command runs in the entry point, and a build with no `libexec/` next to it (development builds,
//! and the variants themselves) never hands over.
//!
//! Before any of this, `serve` started with a `TRANSCRIBE_*` variable starts itself again without them
//! ([`ENGINE_ENV_PREFIX`]), and every build it hands over to starts without them too.
//!
//! In every build, not only a release folder, `serve` also applies the setting itself ([`use_setting`]): a Vulkan
//! build with `cpu` loads models on the CPU, and a build without GPU support warns about `gpu`.
//!
//! The service reports what it runs on in `hello`'s `backend` ([`backend`]): `vulkan` only when this is the
//! Vulkan build and the engine lists a GPU ([`gpu`]), else `cpu`. `serve` also logs the build and its CPU level
//! ([`this_build`], [`cpu_level`]: `baseline` or `v3`), which the protocol does not carry.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

use earful_proto::types::{Backend, BackendChoice};

/// The variable that makes a build only check for a Vulkan device and exit: 0 when it found one.
pub const PROBE_ENV: &str = "EARFUL_PROBE_VULKAN";
/// The variable that forces a build: `cpu`, `v3` or `vulkan`.
pub const OVERRIDE_ENV: &str = "EARFUL_VARIANT";
/// How long the Vulkan probe may take before it counts as failed.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// The prefix of the speech engine's run-time variables (switch-to-transcribe-cpp design 4). They change how the
/// engine runs, and `TRANSCRIBE_DUMP_DIR` makes it write data derived from the person's audio to disk, so the
/// service never runs with one.
pub const ENGINE_ENV_PREFIX: &str = "TRANSCRIBE_";

/// Whether `name` is one of the speech engine's run-time variables ([`ENGINE_ENV_PREFIX`]).
pub fn is_engine_variable(name: &OsStr) -> bool {
    name.as_encoded_bytes()
        .starts_with(ENGINE_ENV_PREFIX.as_bytes())
}

/// Takes the engine's variables that this process has out of the environment `command` passes on.
pub fn without_engine_variables(command: &mut Command) -> &mut Command {
    for (name, _) in std::env::vars_os() {
        if is_engine_variable(&name) {
            command.env_remove(name);
        }
    }
    command
}

/// The builds a release carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    /// The entry point: baseline CPU, no Vulkan.
    Baseline,
    /// ggml built for x86-64-v3.
    V3,
    /// The engine's Vulkan backend.
    Vulkan,
}

impl Variant {
    /// The name `EARFUL_VARIANT` and the log use.
    pub fn name(self) -> &'static str {
        match self {
            Variant::Baseline => "cpu",
            Variant::V3 => "v3",
            Variant::Vulkan => "vulkan",
        }
    }

    /// The variant `EARFUL_VARIANT` names, if any.
    pub fn parse(name: &str) -> Option<Variant> {
        [Variant::Baseline, Variant::V3, Variant::Vulkan]
            .into_iter()
            .find(|v| v.name() == name)
    }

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

/// The build to run, why, and whether that is worth a warning (a GPU was asked for and none answered).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Choice {
    /// The build.
    pub variant: Variant,
    /// Why, for the log.
    pub why: &'static str,
    /// Logged as a warning rather than information.
    pub warn: bool,
}

fn chose(variant: Variant, why: &'static str) -> Choice {
    Choice {
        variant,
        why,
        warn: false,
    }
}

/// The fastest CPU build on `host`. `gpu_tried`: whether the Vulkan build was asked first, for the reason.
fn fastest_cpu(host: &impl Host, gpu_tried: bool) -> Choice {
    if host.has(Variant::V3) && host.cpu_v3() {
        let why = if gpu_tried {
            "no Vulkan device; the CPU has AVX2, FMA and F16C"
        } else {
            "the CPU has AVX2, FMA and F16C"
        };
        chose(Variant::V3, why)
    } else if host.has(Variant::Vulkan) || host.has(Variant::V3) {
        let why = if gpu_tried {
            "no Vulkan device, and no x86-64-v3 CPU build for this CPU"
        } else {
            "no x86-64-v3 CPU build for this CPU"
        };
        chose(Variant::Baseline, why)
    } else {
        chose(Variant::Baseline, "no other build")
    }
}

/// The build to run on `host` (add-backend-setting design 2). `forced` is the build `EARFUL_VARIANT` names, which
/// wins; `setting` is `backend` from `config.toml`.
pub fn choose(host: &impl Host, forced: Option<Variant>, setting: BackendChoice) -> Choice {
    if let Some(v) = forced {
        return if host.has(v) {
            chose(v, "EARFUL_VARIANT asks for it")
        } else {
            chose(
                Variant::Baseline,
                "EARFUL_VARIANT names a build this release does not have",
            )
        };
    }
    if setting == BackendChoice::Cpu {
        let mut choice = fastest_cpu(host, false);
        choice.why = match choice.variant {
            Variant::V3 => "backend = cpu in config.toml; the CPU has AVX2, FMA and F16C",
            _ => "backend = cpu in config.toml",
        };
        return choice;
    }
    if host.has(Variant::Vulkan) && host.vulkan_works() {
        let why = if setting == BackendChoice::Gpu {
            "backend = gpu in config.toml, and a Vulkan device answered the probe"
        } else {
            "a Vulkan device answered the probe"
        };
        return chose(Variant::Vulkan, why);
    }
    let mut choice = fastest_cpu(host, true);
    if setting == BackendChoice::Gpu {
        choice.why = "backend = gpu in config.toml, but no Vulkan device answered the probe; running on the CPU";
        choice.warn = true;
    }
    choice
}

/// `backend` as `config.toml` sets it: `auto` when the file is missing, cannot be read or is not valid, since the
/// service then reports the problem itself (add-backend-setting design 3).
pub fn configured_backend() -> BackendChoice {
    crate::paths::Paths::from_env()
        .ok()
        .and_then(|paths| crate::config::load(&paths.config_file).ok())
        .map_or(BackendChoice::Auto, |config| config.backend)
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

/// The CPU features ggml was built for in this build, such as `AVX2` or `NEON`. `earful version --json` reports
/// them as `cpu_features`, so a release's smoke test can tell its variants apart. transcribe.cpp has no system-info
/// call, so they are the switches the build passed (`TRANSCRIBE_CMAKE_ARGS`, recorded when Earful is compiled):
/// what was asked for, not what ggml did, which the release proves by scanning the built libraries
/// (switch-to-transcribe-cpp design 3). Never `None`: ggml's CPU backend is in every build.
pub fn cpu_features() -> Option<Vec<String>> {
    Some(features_from_cmake_args(
        option_env!("TRANSCRIBE_CMAKE_ARGS").unwrap_or_default(),
        std::env::consts::ARCH,
    ))
}

/// The CPU features `-DGGML_<NAME>=ON` switches in `args` turn on for `arch` (the last switch of a name wins), named
/// as ggml names them; AVX brings SSE3 and SSSE3 with it. On aarch64 the x86 switches do nothing and NEON is always
/// on.
pub fn features_from_cmake_args(args: &str, arch: &str) -> Vec<String> {
    const X86: &[&str] = &[
        "SSE42", "AVX", "AVX2", "FMA", "F16C", "BMI2", "AVX_VNNI", "AVX512",
    ];
    if arch == "aarch64" {
        return vec!["NEON".into()];
    }
    if arch != "x86_64" {
        return Vec::new();
    }
    let mut on: Vec<&str> = Vec::new();
    for arg in args.split_whitespace() {
        let Some((name, value)) = arg.strip_prefix("-DGGML_").and_then(|a| a.split_once('='))
        else {
            continue;
        };
        if !X86.contains(&name) {
            continue;
        }
        on.retain(|n| *n != name);
        if value == "ON" {
            on.push(name);
        }
    }
    let mut out = Vec::new();
    if on.contains(&"AVX") {
        out.extend(["SSE3".to_owned(), "SSSE3".to_owned()]);
    }
    out.extend(
        X86.iter()
            .filter(|n| on.contains(n))
            .map(|n| (*n).to_owned()),
    );
    out
}

/// The build this is: the Vulkan build, else the CPU level of its ggml (`AVX2` among its CPU features is the
/// x86-64-v3 build, which development and CI builds are too).
pub fn this_build() -> Variant {
    build_of(cfg!(feature = "vulkan"), cpu_features().as_deref())
}

/// The build with the engine's Vulkan backend (`vulkan`) or ggml's compile-time CPU `features`.
pub fn build_of(vulkan: bool, features: Option<&[String]>) -> Variant {
    if vulkan {
        Variant::Vulkan
    } else if cpu_level_of(features) == "v3" {
        Variant::V3
    } else {
        Variant::Baseline
    }
}

/// The CPU level ggml is built for here: `v3` or `baseline` (the release's Vulkan build has baseline CPU code).
pub fn cpu_level() -> &'static str {
    cpu_level_of(cpu_features().as_deref())
}

/// `v3` when ggml's compile-time CPU `features` include AVX2 (x86-64-v3), else `baseline`.
pub fn cpu_level_of(features: Option<&[String]>) -> &'static str {
    if features.is_some_and(|f| f.iter().any(|n| n == "AVX2")) {
        "v3"
    } else {
        "baseline"
    }
}

/// The backend the engine runs the model on here, as `hello` reports it (add-voice-dictation design 5).
pub fn backend() -> Backend {
    backend_of(cfg!(feature = "vulkan"), usize::from(gpu().is_some()))
}

/// Whether models may load on the GPU, with `backend` from `config.toml` as `setting` and `forced` when
/// `EARFUL_VARIANT` names a build (it wins). Only `cpu` keeps them off it (add-backend-setting design 2).
pub fn gpu_allowed(setting: BackendChoice, forced: bool) -> bool {
    forced || setting != BackendChoice::Cpu
}

/// Whether the GPU is kept out for this service ([`use_setting`]); a probe or another command never sets it.
static GPU_OFF: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

/// Called once by `serve` before anything loads: `backend` from `config.toml` decides whether models may load on
/// the GPU ([`gpu_allowed`]); `EARFUL_VARIANT` wins. Returns the warning to log, if any ([`setting_note`]).
pub fn use_setting(setting: BackendChoice) -> Option<&'static str> {
    let forced = std::env::var(OVERRIDE_ENV)
        .ok()
        .and_then(|v| Variant::parse(&v))
        .is_some();
    let _ = GPU_OFF.set(!gpu_allowed(setting, forced));
    setting_note(gpu_support(), setting)
}

/// What `serve` warns about `setting` in a build with or without GPU support: `gpu` where there is none.
pub fn setting_note(gpu_support: bool, setting: BackendChoice) -> Option<&'static str> {
    (setting == BackendChoice::Gpu && !gpu_support).then_some(
        "backend = gpu in config.toml, but this Earful has no GPU support; running on the CPU",
    )
}

/// Whether this Earful can run on a GPU: this is a Vulkan build, or its release folder has one.
pub fn gpu_support() -> bool {
    cfg!(feature = "vulkan")
        || std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(release_has_vulkan))
            .unwrap_or(false)
}

/// Whether `dir`, the folder of the running binary, belongs to a release with a Vulkan build: the entry point's
/// folder (`libexec/earful-vulkan` next to it), or `libexec/` itself when a CPU build was handed over to.
pub fn release_has_vulkan(dir: &Path) -> bool {
    let name = Variant::Vulkan.file_name().unwrap_or_default();
    dir.join("libexec").join(name).is_file()
        || (dir.file_name().is_some_and(|n| n == "libexec") && dir.join(name).is_file())
}

/// The backends `hello` lists ([`gpu_support`]).
pub fn backends() -> Vec<Backend> {
    backends_of(gpu_support())
}

/// `cpu`, and `vulkan` with GPU support.
pub fn backends_of(gpu_support: bool) -> Vec<Backend> {
    if gpu_support {
        vec![Backend::Cpu, Backend::Vulkan]
    } else {
        vec![Backend::Cpu]
    }
}

/// Vulkan when the build has the engine's Vulkan backend and it lists `devices` (GPUs, not software rasterisers):
/// models then load onto the first one ([`gpu`]). Without one the engine runs on the CPU, also in the Vulkan build.
pub fn backend_of(vulkan_build: bool, devices: usize) -> Backend {
    if vulkan_build && devices > 0 {
        Backend::Vulkan
    } else {
        Backend::Cpu
    }
}

/// Whether a Vulkan device is a software rasteriser on the CPU (Mesa's lavapipe, shown as `llvmpipe`, or
/// SwiftShader). ggml leaves out devices of Vulkan's CPU type unless `GGML_VK_VISIBLE_DEVICES` names one; then
/// inference runs on the CPU anyway, so it does not count as a GPU.
pub fn is_software_device(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    ["llvmpipe", "lavapipe", "swiftshader"]
        .iter()
        .any(|s| name.contains(s))
}

/// Which of `devices` (each its kind and description, in the engine's order) the models load onto: the first Vulkan
/// device that is not a software rasteriser, as whisper.cpp chose (`gpu_device` 0), even when a discrete GPU comes
/// after it (switch-to-transcribe-cpp design 6). The engine's own choice prefers a discrete GPU, which on the test
/// machine was half as fast as its integrated one.
pub fn gpu_index(devices: &[(&str, &str)]) -> Option<usize> {
    devices
        .iter()
        .position(|(kind, description)| *kind == "vulkan" && !is_software_device(description))
}

/// The Vulkan GPU the models load onto ([`gpu_index`]), listed once per process; `None` in a build without the
/// engine's Vulkan backend, when it lists no GPU, or when `backend = "cpu"` keeps the GPU out ([`use_setting`]). `GGML_VK_VISIBLE_DEVICES` still narrows ggml's list.
pub fn gpu() -> Option<transcribe_cpp::Device> {
    if GPU_OFF.get() == Some(&true) {
        return None;
    }
    #[cfg(feature = "vulkan")]
    {
        static GPU: std::sync::OnceLock<Option<transcribe_cpp::Device>> =
            std::sync::OnceLock::new();
        GPU.get_or_init(|| {
            crate::transcribe::quiet_logging();
            let devices = transcribe_cpp::devices();
            let listed: Vec<(&str, &str)> = devices
                .iter()
                .map(|d| (d.kind.as_str(), d.description.as_str()))
                .collect();
            gpu_index(&listed).map(|i| devices[i].clone())
        })
        .clone()
    }
    #[cfg(not(feature = "vulkan"))]
    {
        None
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
        variant == Variant::Baseline || self.path(variant).is_some_and(|p| p.is_file())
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

/// Answers the Vulkan probe: exit 0 when the engine's Vulkan backend lists a GPU (not a software rasteriser).
fn probe_main() -> ExitCode {
    if gpu().is_some() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

/// Called first by `main`: answers the probe, or execs another build for `serve`. Returns `None` when this build
/// should go on and run the command itself.
pub fn start() -> Option<ExitCode> {
    // Only exactly "1": a stray or empty export must not turn every command into a probe.
    if std::env::var_os(PROBE_ENV).is_some_and(|v| v == "1") {
        return Some(probe_main());
    }
    let mut args = std::env::args_os();
    let argv0 = args.next()?;
    let rest: Vec<OsString> = args.collect();
    if !is_serve(&rest) {
        return None;
    }
    // The engine must never see its run-time variables, and this process cannot take them out of its own
    // environment (`std::env::remove_var` is unsafe, ADR 0005): it starts again without them, as the same process.
    // The new start has none, so this happens once.
    if std::env::vars_os().any(|(name, _)| is_engine_variable(&name)) {
        return Some(restart_without_engine_variables(argv0, &rest));
    }
    let exe = std::env::current_exe().ok()?;
    let machine = Machine {
        libexec: exe.parent()?.join("libexec"),
    };
    if !machine.libexec.is_dir() {
        return None;
    }
    let forced = std::env::var(OVERRIDE_ENV).ok().filter(|v| !v.is_empty());
    let parsed = forced.as_deref().and_then(Variant::parse);
    if let (Some(name), None) = (&forced, parsed) {
        eprintln!("earful: warning: {OVERRIDE_ENV}={name} is not cpu, v3 or vulkan; ignoring it");
    }
    let choice = choose(&machine, parsed, configured_backend());
    let level = if choice.warn { "warning" } else { "info" };
    eprintln!(
        "earful: {level}: running the {} build: {}",
        choice.variant.name(),
        choice.why
    );
    let target = machine.path(choice.variant)?;
    exec(&target, argv0, &rest);
    // exec returned, so it failed: run here, on the baseline build.
    None
}

/// Runs this program again with the same arguments and without the engine's variables. Returns only when that
/// fails, and then refuses to serve rather than serve with them.
#[cfg(unix)]
fn restart_without_engine_variables(argv0: OsString, args: &[OsString]) -> ExitCode {
    use std::os::unix::process::CommandExt;
    // `/proc/self/exe` is this very image, even when the file was replaced since it started (an upgrade).
    let err =
        without_engine_variables(Command::new("/proc/self/exe").arg0(argv0).args(args)).exec();
    eprintln!(
        "earful: error: cannot start the service without the {ENGINE_ENV_PREFIX}* variables: {err}"
    );
    ExitCode::FAILURE
}

#[cfg(not(unix))]
fn restart_without_engine_variables(_argv0: OsString, _args: &[OsString]) -> ExitCode {
    ExitCode::FAILURE
}

#[cfg(unix)]
fn exec(target: &Path, argv0: OsString, args: &[OsString]) {
    use std::os::unix::process::CommandExt;
    let err = without_engine_variables(Command::new(target).arg0(argv0).args(args)).exec();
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

    #[test]
    fn reads_the_cpu_features_from_the_build_settings() {
        // switch-to-transcribe-cpp design 3: what the build asked ggml for, from `TRANSCRIBE_CMAKE_ARGS`.
        let common = "-DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_CCACHE=OFF";
        let v3 = format!(
            "{common} -DGGML_SSE42=ON -DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_BMI2=ON"
        );
        assert_eq!(
            features_from_cmake_args(&v3, "x86_64"),
            [
                "SSE3", "SSSE3", "SSE42", "AVX", "AVX2", "FMA", "F16C", "BMI2"
            ]
        );
        let baseline = format!(
            "{common} -DTRANSCRIBE_X86_CONSERVATIVE=ON -DGGML_SSE42=OFF -DGGML_AVX=OFF -DGGML_AVX2=OFF \
             -DGGML_FMA=OFF -DGGML_F16C=OFF -DGGML_BMI2=OFF"
        );
        assert!(features_from_cmake_args(&baseline, "x86_64").is_empty());
        assert!(features_from_cmake_args("", "x86_64").is_empty());
        // The Vulkan switch is a backend, not a CPU feature; aarch64 always has NEON.
        assert!(
            features_from_cmake_args(&format!("{common} -DGGML_VULKAN=ON"), "x86_64").is_empty()
        );
        assert_eq!(features_from_cmake_args(common, "aarch64"), ["NEON"]);
        // A switch turned on, then off again, is off.
        assert!(features_from_cmake_args("-DGGML_AVX2=ON -DGGML_AVX2=OFF", "x86_64").is_empty());
    }

    #[test]
    fn this_build_reports_its_cpu_features() {
        let features = cpu_features().expect("every build has ggml's CPU backend");
        if cfg!(target_arch = "aarch64") {
            assert_eq!(features, ["NEON"]);
        }
    }

    #[test]
    fn names_this_build_from_its_features() {
        let f = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let v3 = f(&[
            "SSE3", "SSSE3", "AVX", "AVX2", "F16C", "FMA", "BMI2", "REPACK",
        ]);
        assert_eq!(build_of(false, Some(&v3)), Variant::V3);
        assert_eq!(build_of(false, Some(&f(&["REPACK"]))), Variant::Baseline);
        assert_eq!(
            build_of(false, Some(&f(&["NEON", "ARM_FMA"]))),
            Variant::Baseline
        );
        assert_eq!(build_of(false, None), Variant::Baseline);
        // The Vulkan build has baseline CPU code; it is named for its GPU backend.
        assert_eq!(build_of(true, Some(&f(&["REPACK"]))), Variant::Vulkan);
        assert_eq!(cpu_level_of(Some(&v3)), "v3");
        assert_eq!(cpu_level_of(Some(&f(&["NEON"]))), "baseline");
        assert_eq!(cpu_level_of(None), "baseline");
    }

    #[test]
    fn reports_vulkan_only_when_the_engine_runs_on_a_device() {
        assert_eq!(backend_of(false, 0), Backend::Cpu);
        assert_eq!(backend_of(false, 2), Backend::Cpu);
        // The Vulkan build without a device (EARFUL_VARIANT=vulkan, say): the engine runs on the CPU.
        assert_eq!(backend_of(true, 0), Backend::Cpu);
        assert_eq!(backend_of(true, 1), Backend::Vulkan);
    }

    #[test]
    fn models_load_onto_the_first_vulkan_gpu() {
        // switch-to-transcribe-cpp design 6: the first Vulkan device that is not a software rasteriser, as
        // whisper.cpp chose, even when a discrete GPU comes after it.
        let cpu = ("cpu", "Intel(R) Xeon(R) CPU E3-1505M v6");
        let igpu = ("vulkan", "Intel(R) HD Graphics P630 (KBL GT2)");
        let dgpu = ("vulkan", "Quadro M2200 (NVK GM206)");
        let soft = ("vulkan", "llvmpipe (LLVM 21.1.8, 256 bits)");
        assert_eq!(gpu_index(&[cpu, igpu, dgpu]), Some(1));
        assert_eq!(gpu_index(&[igpu, dgpu]), Some(0));
        assert_eq!(gpu_index(&[soft, dgpu, igpu]), Some(1));
        assert_eq!(gpu_index(&[cpu, soft]), None);
        assert_eq!(gpu_index(&[]), None);
    }

    #[test]
    fn software_rasterisers_are_not_gpus() {
        assert!(is_software_device("llvmpipe (LLVM 21.1.8, 256 bits)"));
        assert!(is_software_device("Lavapipe"));
        assert!(is_software_device("SwiftShader Device (Subzero)"));
        assert!(!is_software_device("Intel(R) HD Graphics P630 (KBL GT2)"));
        assert!(!is_software_device("Quadro M2200 (NVK GM206)"));
        assert!(!is_software_device("AMD Radeon RX 7800 XT (RADV NAVI32)"));
    }

    #[test]
    fn this_build_reports_its_backend() {
        if cfg!(feature = "vulkan") {
            assert_eq!(this_build(), Variant::Vulkan);
        } else {
            assert_ne!(this_build(), Variant::Vulkan);
            assert_eq!(backend(), Backend::Cpu);
        }
    }

    fn choose0(host: &Fake) -> Variant {
        choose(host, None, BackendChoice::Auto).variant
    }

    #[test]
    fn the_override_wins_without_a_probe_and_falls_back_when_missing() {
        let host = fake(true, true, false, true);
        assert_eq!(
            choose(&host, Some(Variant::Baseline), BackendChoice::Gpu).variant,
            Variant::Baseline
        );
        assert!(!host.probed.get());
        assert_eq!(
            choose(&host, Some(Variant::V3), BackendChoice::Auto).variant,
            Variant::V3
        );
        assert_eq!(
            choose(
                &fake(false, true, true, true),
                Some(Variant::V3),
                BackendChoice::Auto
            )
            .variant,
            Variant::Baseline
        );
        assert_eq!(Variant::parse("cpu"), Some(Variant::Baseline));
        assert_eq!(Variant::parse("vulkan"), Some(Variant::Vulkan));
        assert_eq!(Variant::parse("gpu"), None);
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
    fn backend_cpu_never_probes_and_picks_the_fastest_cpu_build() {
        let host = fake(true, true, true, true);
        let choice = choose(&host, None, BackendChoice::Cpu);
        assert_eq!(choice.variant, Variant::V3);
        assert!(choice.why.contains("backend = cpu"), "{}", choice.why);
        assert!(!host.probed.get());
        assert!(!choice.warn);
        let host = fake(true, true, false, true);
        assert_eq!(
            choose(&host, None, BackendChoice::Cpu).variant,
            Variant::Baseline
        );
        assert!(!host.probed.get());
        // aarch64: no v3 build.
        assert_eq!(
            choose(&fake(false, true, true, true), None, BackendChoice::Cpu).variant,
            Variant::Baseline
        );
    }

    #[test]
    fn backend_gpu_runs_vulkan_or_warns_and_runs_on_the_cpu() {
        let choice = choose(&fake(true, true, true, true), None, BackendChoice::Gpu);
        assert_eq!(choice.variant, Variant::Vulkan);
        assert!(!choice.warn);
        let choice = choose(&fake(true, true, true, false), None, BackendChoice::Gpu);
        assert_eq!(choice.variant, Variant::V3);
        assert!(choice.warn);
        assert!(
            choice.why.contains("no Vulkan device answered"),
            "{}",
            choice.why
        );
        // Auto falls back the same way, without the warning.
        let choice = choose(&fake(true, true, true, false), None, BackendChoice::Auto);
        assert_eq!(choice.variant, Variant::V3);
        assert!(!choice.warn);
    }

    #[test]
    fn earful_variant_wins_over_the_setting() {
        let host = fake(true, true, true, true);
        let choice = choose(&host, Some(Variant::Vulkan), BackendChoice::Cpu);
        assert_eq!(choice.variant, Variant::Vulkan);
        assert!(choice.why.contains("EARFUL_VARIANT"), "{}", choice.why);
        assert_eq!(
            choose(&host, Some(Variant::Baseline), BackendChoice::Gpu).variant,
            Variant::Baseline
        );
    }

    #[test]
    fn backend_cpu_keeps_a_vulkan_build_off_the_gpu() {
        // Every build, not only a release folder (review of #132): a Vulkan build honours `cpu`.
        assert!(!gpu_allowed(BackendChoice::Cpu, false));
        // EARFUL_VARIANT wins over the setting.
        assert!(gpu_allowed(BackendChoice::Cpu, true));
        assert!(gpu_allowed(BackendChoice::Auto, false));
        assert!(gpu_allowed(BackendChoice::Gpu, false));
    }

    #[test]
    fn backend_gpu_in_a_build_without_gpu_support_says_so() {
        let note = setting_note(false, BackendChoice::Gpu).expect("a note");
        assert!(note.contains("no GPU support"), "{note}");
        assert_eq!(setting_note(true, BackendChoice::Gpu), None);
        assert_eq!(setting_note(false, BackendChoice::Cpu), None);
        assert_eq!(setting_note(false, BackendChoice::Auto), None);
    }

    #[test]
    fn hello_lists_vulkan_only_with_gpu_support() {
        assert_eq!(backends_of(false), vec![Backend::Cpu]);
        assert_eq!(backends_of(true), vec![Backend::Cpu, Backend::Vulkan]);
    }

    #[test]
    fn a_release_folder_with_a_vulkan_build_has_gpu_support() {
        let root = std::env::temp_dir().join(format!("earful-gpu-support-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("libexec")).unwrap();
        // A folder without a Vulkan build: development builds, Nix.
        assert!(!release_has_vulkan(&root));
        assert!(!release_has_vulkan(&root.join("libexec")));
        std::fs::write(root.join("libexec/earful-vulkan"), "").unwrap();
        // The entry point, and a CPU build it handed over to in `libexec/`.
        assert!(release_has_vulkan(&root));
        assert!(release_has_vulkan(&root.join("libexec")));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn picks_vulkan_when_a_device_starts() {
        assert_eq!(choose0(&fake(true, true, true, true)), Variant::Vulkan);
        assert_eq!(choose0(&fake(true, true, false, true)), Variant::Vulkan);
    }

    #[test]
    fn picks_v3_on_a_cpu_with_avx2_when_vulkan_fails() {
        assert_eq!(choose0(&fake(true, true, true, false)), Variant::V3);
        assert_eq!(choose0(&fake(true, false, true, false)), Variant::V3);
    }

    #[test]
    fn picks_the_baseline_on_a_cpu_without_avx2() {
        assert_eq!(choose0(&fake(true, true, false, false)), Variant::Baseline);
    }

    #[test]
    fn aarch64_has_no_v3_build() {
        assert_eq!(choose0(&fake(false, true, true, false)), Variant::Baseline);
        assert_eq!(choose0(&fake(false, true, true, true)), Variant::Vulkan);
    }

    #[test]
    fn development_builds_never_probe() {
        let host = fake(false, false, true, true);
        assert_eq!(
            choose(&host, None, BackendChoice::Auto).variant,
            Variant::Baseline
        );
        assert!(!host.probed.get());
    }

    #[test]
    fn engine_variables_are_every_transcribe_one() {
        let engine = |name: &str| is_engine_variable(std::ffi::OsStr::new(name));
        assert!(engine("TRANSCRIBE_DUMP_DIR"));
        assert!(engine("TRANSCRIBE_BACKENDS"));
        assert!(engine("TRANSCRIBE_"));
        assert!(!engine("TRANSCRIBE"));
        assert!(!engine("transcribe_dump_dir"));
        assert!(!engine("GGML_VK_VISIBLE_DEVICES"));
        assert!(!engine("EARFUL_VARIANT"));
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

        /// Writes the fake build from a child process. Written from this one, a child that another test forks
        /// at that moment inherits the open file until it execs, and running the script then fails with "text
        /// file busy" (ETXTBSY). Renaming the file would not help: the open file is the same inode.
        fn script(dir: &Path, body: &str) -> PathBuf {
            use std::io::Write;
            let path = dir.join("earful-vulkan");
            let mut child = Command::new("sh")
                .args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"])
                .arg(&path)
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            write!(stdin, "#!/bin/sh\n{body}\n").unwrap();
            drop(stdin);
            assert!(child.wait().unwrap().success());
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
            let fakes = crate::hang::Fakes::new();
            let driver = script(&d, &format!("exec {}", fakes.hang()));
            assert!(!crate::hang::within("the probe", move || {
                // timing: the probe's own timeout, which this test is about
                probe(&driver, Duration::from_millis(200))
            }));
        }
    }
}
