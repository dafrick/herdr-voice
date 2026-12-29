//! The builds of Earful's speech engine and what the service runs on (add-voice-dictation design 5 and 18;
//! isolate-speech-engine design 9).
//!
//! A release holds one `earful` and, in `libexec/`, the worker builds: the baseline CPU build, `-v3` (x86_64 only:
//! ggml for x86-64-v3) and `-vulkan`. [`Variant`] names them as `EARFUL_VARIANT` does; `earful::worker::choice`
//! chooses one when `serve` starts. The service no longer hands over to another build of itself.
//!
//! `backend` in `config.toml` (add-backend-setting design 2) chooses the worker build too; `serve` warns about `gpu`
//! in an Earful without GPU support, an install without the Vulkan worker build ([`use_setting`], [`gpu_support`]). `hello` lists the backends ([`backends`]).

use std::ffi::OsStr;
use std::path::Path;
use std::process::Command;

use earful_proto::types::{Backend, BackendChoice};

/// The variable that forces a build: `cpu`, `v3` or `vulkan`.
pub const OVERRIDE_ENV: &str = "EARFUL_VARIANT";
/// The prefix of the speech engine's run-time variables (switch-to-transcribe-cpp design 4). They change how the
/// engine runs, and `TRANSCRIBE_DUMP_DIR` makes it write data derived from the person's audio to disk. The CLI does not
/// pass them to a service it starts, and the worker gets none of the service's environment (isolate-speech-engine
/// design 3).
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

/// Called once by `serve`: the warning to log about `backend` in `config.toml`, if any ([`setting_note`]). The
/// worker choice applies the setting (`earful::worker::choice`, add-backend-setting design 2).
pub fn use_setting(setting: BackendChoice) -> Option<&'static str> {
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
