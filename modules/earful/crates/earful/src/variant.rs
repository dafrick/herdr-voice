//! The builds of Earful's speech engine and what the service runs on (add-voice-dictation design 5 and 18;
//! isolate-speech-engine design 9).
//!
//! A release holds one `earful` and, in `libexec/`, the worker builds: the baseline CPU build, `-v3` (x86_64 only:
//! ggml for x86-64-v3) and `-vulkan`. [`Variant`] names them as `EARFUL_VARIANT` does; `earful::worker::choice`
//! chooses one when `serve` starts. The service no longer hands over to another build of itself.
//!
//! Before anything else, `serve` started with a `TRANSCRIBE_*` variable starts itself again without them
//! ([`ENGINE_ENV_PREFIX`], [`start`]).
//!
//! `backend` in `config.toml` (add-backend-setting design 2) also holds in the service itself ([`use_setting`]),
//! and it warns about `gpu` in an Earful without GPU support: an install without the Vulkan worker build
//! ([`gpu_support`]). `hello` lists the backends ([`backends`]).

use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::process::{Command, ExitCode};

use earful_proto::types::{Backend, BackendChoice};

/// The variable that forces a build: `cpu`, `v3` or `vulkan`.
pub const OVERRIDE_ENV: &str = "EARFUL_VARIANT";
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

/// Whether this Earful can run on a GPU: its install has the Vulkan worker build ([`install_has_vulkan`]).
pub fn gpu_support() -> bool {
    std::env::current_exe().is_ok_and(|exe| install_has_vulkan(&exe))
}

/// Whether the worker builds for the service at `exe` include the Vulkan one (`earful::worker::locate`).
pub fn install_has_vulkan(exe: &Path) -> bool {
    crate::worker::installed(exe).is_ok_and(|i| i.path(Variant::Vulkan).is_some())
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

/// Whether `args` (without the program name) run `serve`: its first word that is not a flag.
pub fn is_serve(args: &[OsString]) -> bool {
    args.iter()
        .find(|a| !a.to_string_lossy().starts_with('-'))
        .is_some_and(|a| a == "serve")
}

/// Called first by `main`: `serve` with the engine's variables starts again without them. Returns `None` when this
/// process should go on and run the command itself.
pub fn start() -> Option<ExitCode> {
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

#[cfg(not(unix))]
fn exec(_target: &Path, _argv0: OsString, _args: &[OsString]) {}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn a_build_without_vulkan_reports_the_cpu() {
        if !cfg!(feature = "vulkan") {
            assert_eq!(backend(), Backend::Cpu);
        }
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
    fn an_install_with_a_vulkan_worker_build_has_gpu_support() {
        // The Vulkan worker build next to the others (isolate-speech-engine design 9), in each layout; a service
        // build named `earful-vulkan` is not one.
        let root = crate::scratch::Scratch::new("earful-gpu-support");
        let put = |file: &str| {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        };
        assert!(
            !install_has_vulkan(&root.join("earful")),
            "no worker at all"
        );
        put("libexec/earful-transcribe");
        put("libexec/earful-vulkan");
        assert!(!install_has_vulkan(&root.join("earful")));
        put("libexec/earful-transcribe-vulkan");
        assert!(install_has_vulkan(&root.join("earful")));
        put("nix/bin/earful");
        put("nix/libexec/earful/earful-transcribe");
        assert!(!install_has_vulkan(&root.join("nix/bin/earful")));
        put("nix/libexec/earful/earful-transcribe-vulkan");
        assert!(install_has_vulkan(&root.join("nix/bin/earful")));
    }

    #[test]
    fn earful_variant_names_the_builds() {
        assert_eq!(Variant::parse("cpu"), Some(Variant::Baseline));
        assert_eq!(Variant::parse("v3"), Some(Variant::V3));
        assert_eq!(Variant::parse("vulkan"), Some(Variant::Vulkan));
        assert_eq!(Variant::parse("gpu"), None);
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
    fn restarts_without_engine_variables_only_for_serve() {
        let args = |a: &[&str]| a.iter().map(OsString::from).collect::<Vec<_>>();
        assert!(is_serve(&args(&["serve"])));
        assert!(is_serve(&args(&["--json", "serve", "--detach"])));
        assert!(!is_serve(&args(&[])));
        assert!(!is_serve(&args(&["status"])));
        assert!(!is_serve(&args(&["service", "connect"])));
        assert!(!is_serve(&args(&["version", "serve"])));
    }
}
