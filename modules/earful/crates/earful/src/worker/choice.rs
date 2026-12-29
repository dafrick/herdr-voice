//! Which worker build the service starts (isolate-speech-engine design 9): the rule the service builds were chosen by,
//! now about the worker. `EARFUL_VARIANT`, then `backend` in the config, then the Vulkan build, whose own `ready` is
//! the probe (with Landlock's file rules and a GPU listed, it stays as the worker; the transcriber falls back to
//! [`Plan::cpu`] otherwise), then v3 if the CPU has its features, else the baseline.

use std::ffi::OsString;
use std::path::Path;
use std::sync::Arc;

use earful_proto::types::BackendChoice;

use super::locate::Installed;
use super::pin::Pinned;
use super::transcriber::{Build, Builds};
use super::vulkan::{Log, ShaderCache};
use crate::variant::Variant;

/// What the choice looks at; tests pass fakes.
pub trait Host {
    /// Whether this install has the worker build.
    fn has(&self, variant: Variant) -> bool;
    /// Whether the CPU runs the x86-64-v3 build.
    fn cpu_v3(&self) -> bool;
}

/// The builds to try, in order, and why.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Plan {
    /// The Vulkan build, tried first, when the choice allows it and the install has it.
    pub gpu: Option<Variant>,
    /// The CPU build: alone, or when the Vulkan build's `ready` fails as the probe.
    pub cpu: Variant,
    /// Why, for the log.
    pub why: &'static str,
    /// Whether the reason is worth a warning (a build `EARFUL_VARIANT` names is missing).
    pub warn: bool,
    /// Whether a Vulkan probe that fails is worth a warning: a GPU was asked for (`backend = gpu`, or
    /// `EARFUL_VARIANT=vulkan`).
    pub gpu_asked: bool,
    /// Whether `EARFUL_VARIANT` chose the build, so a GPU crash saves no `backend` (design 9).
    pub forced: bool,
}

/// The fastest CPU build on `host`.
fn fastest_cpu(host: &impl Host) -> Variant {
    if host.has(Variant::V3) && host.cpu_v3() {
        Variant::V3
    } else {
        Variant::Baseline
    }
}

/// The plan on `host`: `forced` is the build `EARFUL_VARIANT` names, which wins; `setting` is `backend` from
/// `config.toml`.
pub fn plan(host: &impl Host, forced: Option<Variant>, setting: BackendChoice) -> Plan {
    let cpu = fastest_cpu(host);
    let plan = |gpu, cpu, why, warn, gpu_asked| Plan {
        gpu,
        cpu,
        why,
        warn,
        gpu_asked,
        forced: forced.is_some(),
    };
    match forced {
        Some(v) if !host.has(v) => plan(
            None,
            Variant::Baseline,
            "EARFUL_VARIANT names a worker build this install does not have",
            true,
            false,
        ),
        Some(Variant::Vulkan) => plan(
            Some(Variant::Vulkan),
            cpu,
            "EARFUL_VARIANT asks for the Vulkan build",
            false,
            true,
        ),
        Some(v) => plan(None, v, "EARFUL_VARIANT asks for it", false, false),
        None if setting == BackendChoice::Cpu => {
            plan(None, cpu, "backend = cpu in config.toml", false, false)
        }
        None => {
            let gpu = host.has(Variant::Vulkan).then_some(Variant::Vulkan);
            let why = match (gpu, setting) {
                (Some(_), _) => "the Vulkan build is tried first",
                (None, BackendChoice::Gpu) => {
                    "backend = gpu in config.toml, but this install has no Vulkan build; running on the CPU"
                }
                (None, _) => "this install has no Vulkan build",
            };
            let warn = gpu.is_none() && setting == BackendChoice::Gpu;
            plan(gpu, cpu, why, warn, setting == BackendChoice::Gpu)
        }
    }
}

/// The machine, over the worker builds `installed` found.
pub struct Machine<'a>(pub &'a Installed);

impl Host for Machine<'_> {
    fn has(&self, variant: Variant) -> bool {
        self.0.path(variant).is_some()
    }
    fn cpu_v3(&self) -> bool {
        crate::variant::cpu_has_v3()
    }
}

/// The builds `plan` names, from `installed` (opened, and checked against their hashes, [`super::pin`]): the Vulkan one with its shader cache folder under `cache_home` for
/// Earful `version`, named to it in `--shader-cache` and in the environment of design 3, which takes the service's
/// own variables from `service_env`. Without a cache home there is no Vulkan build to start, which the second value
/// says.
pub fn builds(
    installed: &Pinned,
    plan: &Plan,
    version: &str,
    cache_home: Option<&Path>,
    service_env: impl Fn(&str) -> Option<OsString>,
    log: Log,
) -> (Builds, Option<String>) {
    let build = |variant| installed.build(variant);
    let cpu = Build::opened(build(plan.cpu).unwrap_or(installed.baseline()), vec![]);
    let mut note = None;
    let gpu = plan.gpu.and_then(build).and_then(|opened| {
        let Some(home) = cache_home else {
            note = Some(
                "neither XDG_CACHE_HOME nor HOME is set to an absolute path, so the GPU speech engine has no \
                 shader cache folder; running on the CPU"
                    .to_owned(),
            );
            return None;
        };
        let cache = match ShaderCache::new(home, version) {
            Ok(cache) => cache.logging_to(log),
            Err(e) => {
                note = Some(format!("the GPU speech engine has no shader cache folder ({e}); running on the CPU"));
                return None;
            }
        };
        let folder = cache.folder();
        Some(Build {
            args: vec!["--shader-cache".into(), folder.clone().into()],
            env: super::vulkan::environment(service_env, &folder),
            cache: Some(cache),
            ..Build::opened(opened, vec![])
        })
    });
    let builds = Builds {
        gpu,
        cpu,
        gpu_asked: plan.gpu_asked,
        forced: plan.forced,
    };
    (builds, note)
}

/// The release service's worker setup (design 5, 9, 10a): the worker builds of the `earful` at `exe`, pinned now, at
/// start, before it serves ([`super::pin`]); the plan from `forced` (`EARFUL_VARIANT`) and `backend`, logged; the
/// Vulkan build with its shader cache folder under `cache_home` and its environment from `service_env`. A broken
/// install is logged now and refuses every dictation (`error_internal`).
pub fn setup(
    exe: &Path,
    models: std::path::PathBuf,
    forced: Option<Variant>,
    backend: BackendChoice,
    cache_home: Option<&Path>,
    service_env: impl Fn(&str) -> Option<OsString>,
    log: super::Lines,
) -> super::Setup {
    let version = env!("CARGO_PKG_VERSION");
    let builds = super::installed(exe).and_then(|installed| {
        let pinned = super::pin::pin(&installed)?;
        let plan = plan(&Machine(&installed), forced, backend);
        let level = if plan.warn { "warning" } else { "info" };
        log(&match plan.gpu {
            Some(gpu) => format!(
                "earful: {level}: trying the {} worker build, else the {} one: {}",
                gpu.name(),
                plan.cpu.name(),
                plan.why
            ),
            None => format!(
                "earful: {level}: running the {} worker build: {}",
                plan.cpu.name(),
                plan.why
            ),
        });
        let log_cache = Arc::clone(&log);
        let (builds, note) = builds(&pinned, &plan, version, cache_home, service_env, log_cache);
        if let Some(note) = note {
            log(&format!("earful: warning: {note}"));
        }
        Ok(builds)
    });
    if let Err(why) = &builds {
        log(&format!(
            "earful: error: {}",
            crate::transcribe::TranscribeError::Install(why.clone())
        ));
    }
    super::Setup {
        builds,
        models,
        version: version.to_owned(),
        policy: super::Policy::Engine,
        clock: Arc::new(super::clock::RealClock::new()),
        log,
        #[cfg(any(test, feature = "test-mode"))]
        threads: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::Scratch;

    #[test]
    fn the_vulkan_build_gets_its_cache_folder_and_environment_and_the_cpu_build_none() {
        let dir = Scratch::new("earful-choice-builds");
        std::fs::create_dir_all(dir.join("libexec")).unwrap();
        let mut list = String::new();
        for name in [
            "earful-transcribe",
            "earful-transcribe-v3",
            "earful-transcribe-vulkan",
        ] {
            std::fs::write(dir.join("libexec").join(name), name).unwrap();
            let sha: String = <sha2::Sha256 as sha2::Digest>::digest(name.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            list.push_str(&format!("{sha}  {name}\n"));
        }
        std::fs::write(dir.join("libexec").join(super::super::pin::LIST), list).unwrap();
        let installed =
            super::super::pin::pin(&super::super::installed(&dir.join("earful")).unwrap()).unwrap();
        let plan = Plan {
            gpu: Some(Variant::Vulkan),
            cpu: Variant::V3,
            why: "",
            warn: false,
            gpu_asked: false,
            forced: false,
        };
        let env = |name: &str| (name == "VK_ICD_FILENAMES").then(|| OsString::from("/icd.json"));
        let (b, note) = builds(
            &installed,
            &plan,
            "1.0.0",
            Some(Path::new("/c")),
            env,
            Arc::new(|_: &str| {}),
        );
        assert_eq!(note, None);
        assert_eq!(
            b.cpu.installed(),
            Some(dir.join("libexec/earful-transcribe-v3").as_path())
        );
        assert_eq!(
            std::fs::read(&b.cpu.binary).unwrap(),
            b"earful-transcribe-v3"
        );
        assert!(b.cpu.args.is_empty() && b.cpu.env.is_empty() && b.cpu.cache.is_none());
        let gpu = b.gpu.unwrap();
        assert_eq!(
            gpu.installed(),
            Some(dir.join("libexec/earful-transcribe-vulkan").as_path())
        );
        assert_eq!(
            std::fs::read(&gpu.binary).unwrap(),
            b"earful-transcribe-vulkan"
        );
        let folder = Path::new("/c/earful/shader-cache/1.0.0");
        assert_eq!(gpu.args, [OsString::from("--shader-cache"), folder.into()]);
        let value = |name: &str| {
            gpu.env
                .iter()
                .find(|(n, _)| n == name)
                .map(|(_, v)| v.clone())
        };
        assert_eq!(value("VK_ICD_FILENAMES"), Some("/icd.json".into()));
        assert_eq!(value("MESA_SHADER_CACHE_DIR"), Some(folder.into()));
        assert_eq!(gpu.cache.unwrap().folder(), folder);
        // Without a cache home: the CPU build alone, and why.
        let (b, note) = builds(
            &installed,
            &plan,
            "1.0.0",
            None,
            |_| None,
            Arc::new(|_: &str| {}),
        );
        assert!(b.gpu.is_none());
        assert!(note.unwrap().contains("shader cache"));
    }

    /// A release folder with `earful` and the baseline worker, listed with its hash.
    fn release(name: &str) -> Scratch {
        let dir = Scratch::new(name);
        std::fs::create_dir_all(dir.join("libexec")).unwrap();
        std::fs::write(dir.join("libexec/earful-transcribe"), "worker").unwrap();
        let sha: String = <sha2::Sha256 as sha2::Digest>::digest(b"worker")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        std::fs::write(
            dir.join("libexec").join(super::super::pin::LIST),
            format!("{sha}  earful-transcribe\n"),
        )
        .unwrap();
        dir
    }

    fn release_setup(
        dir: &Path,
        lines: &Arc<std::sync::Mutex<Vec<String>>>,
    ) -> super::super::Setup {
        let lines = Arc::clone(lines);
        setup(
            &dir.join("earful"),
            dir.join("models"),
            None,
            BackendChoice::Auto,
            None,
            |_| None,
            Arc::new(move |line: &str| lines.lock().unwrap().push(line.to_owned())),
        )
    }

    #[test]
    fn the_release_service_pins_its_workers_at_start_and_runs_the_chosen_one_as_hashed() {
        let dir = release("earful-choice-setup");
        let lines = Arc::new(std::sync::Mutex::new(Vec::new()));
        let setup = release_setup(&dir, &lines);
        let builds = setup.builds.unwrap();
        assert_eq!(
            builds.cpu.installed(),
            Some(dir.join("libexec/earful-transcribe").as_path())
        );
        assert!(builds.gpu.is_none());
        assert_eq!(setup.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(setup.policy, super::super::Policy::Engine);
        assert_eq!(setup.models, dir.join("models"));
        // Pinned at start: a build whose path is replaced after it was hashed still runs as the file that was hashed.
        std::fs::write(dir.join("libexec/new"), "changed").unwrap();
        std::fs::rename(
            dir.join("libexec/new"),
            dir.join("libexec/earful-transcribe"),
        )
        .unwrap();
        assert_eq!(std::fs::read(&builds.cpu.binary).unwrap(), b"worker");
        let lines = lines.lock().unwrap();
        assert!(
            lines.iter().any(|l| l
                == "earful: info: running the cpu worker build: this install has no Vulkan build"),
            "{lines:?}"
        );
    }

    #[test]
    fn a_broken_install_is_found_at_start_logged_and_refuses_every_build() {
        let dir = release("earful-choice-broken");
        std::fs::write(dir.join("libexec/earful-transcribe"), "changed").unwrap();
        let lines = Arc::new(std::sync::Mutex::new(Vec::new()));
        let setup = release_setup(&dir, &lines);
        let why = setup.builds.unwrap_err();
        assert!(
            why.ends_with("earful-transcribe is not the build Earful was released with"),
            "{why}"
        );
        let lines = lines.lock().unwrap();
        assert_eq!(
            *lines,
            [format!(
                "earful: error: Earful's install is broken: {why}; reinstall Earful"
            )]
        );
    }

    struct Fake {
        builds: Vec<Variant>,
        v3: bool,
    }

    impl Host for Fake {
        fn has(&self, variant: Variant) -> bool {
            variant == Variant::Baseline || self.builds.contains(&variant)
        }
        fn cpu_v3(&self) -> bool {
            self.v3
        }
    }

    fn all(v3: bool) -> Fake {
        Fake {
            builds: vec![Variant::V3, Variant::Vulkan],
            v3,
        }
    }

    fn tried(p: Plan) -> (Option<Variant>, Variant) {
        (p.gpu, p.cpu)
    }

    #[test]
    fn auto_tries_the_vulkan_build_then_the_fastest_cpu_build() {
        let p = plan(&all(true), None, BackendChoice::Auto);
        assert_eq!(tried(p), (Some(Variant::Vulkan), Variant::V3));
        assert!(!p.gpu_asked && !p.warn);
        let p = plan(&all(false), None, BackendChoice::Auto);
        assert_eq!(tried(p), (Some(Variant::Vulkan), Variant::Baseline));
        // The v3 build only when the install has it.
        let cpu_only = Fake {
            builds: vec![],
            v3: true,
        };
        assert_eq!(
            tried(plan(&cpu_only, None, BackendChoice::Auto)),
            (None, Variant::Baseline)
        );
    }

    #[test]
    fn backend_cpu_never_tries_the_gpu_and_gpu_warns_when_there_is_no_vulkan_build() {
        assert_eq!(
            tried(plan(&all(true), None, BackendChoice::Cpu)),
            (None, Variant::V3)
        );
        let p = plan(&all(true), None, BackendChoice::Gpu);
        assert_eq!(tried(p), (Some(Variant::Vulkan), Variant::V3));
        assert!(p.gpu_asked && !p.warn);
        let no_vulkan = Fake {
            builds: vec![Variant::V3],
            v3: false,
        };
        let p = plan(&no_vulkan, None, BackendChoice::Gpu);
        assert_eq!(tried(p), (None, Variant::Baseline));
        assert!(p.warn, "{}", p.why);
    }

    #[test]
    fn earful_variant_wins_over_the_setting() {
        for setting in [BackendChoice::Auto, BackendChoice::Cpu, BackendChoice::Gpu] {
            assert_eq!(
                tried(plan(&all(false), Some(Variant::Vulkan), setting)),
                (Some(Variant::Vulkan), Variant::Baseline)
            );
            // A forced v3 runs even where the CPU check would not pick it: troubleshooting.
            assert_eq!(
                tried(plan(&all(false), Some(Variant::V3), setting)),
                (None, Variant::V3)
            );
            assert_eq!(
                tried(plan(&all(true), Some(Variant::Baseline), setting)),
                (None, Variant::Baseline)
            );
        }
        let missing = plan(
            &Fake {
                builds: vec![],
                v3: true,
            },
            Some(Variant::Vulkan),
            BackendChoice::Auto,
        );
        assert_eq!(tried(missing), (None, Variant::Baseline));
        assert!(missing.warn);
        // A GPU crash then leaves `backend` alone (design 9); the setting's own choice does not.
        assert!(plan(&all(true), Some(Variant::Vulkan), BackendChoice::Auto).forced);
        assert!(!plan(&all(true), None, BackendChoice::Gpu).forced);
    }
}
