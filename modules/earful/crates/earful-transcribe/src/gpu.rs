//! What the Vulkan build needs beyond the CPU build's confinement (isolate-speech-engine design 3, 4, 8): the
//! environment the service gives it, the Landlock rows that let the Vulkan loader and the driver start, and the
//! devices it found. The rows are built here from what the worker sees before Landlock (its environment and the
//! listings of `/dev`, `/dev/dri` and `/sys/devices`), so they are tested without a GPU; the Vulkan build applies them
//! ([`crate::landlock_rules::apply`]).

use std::path::{Path, PathBuf};

use landlock::{AccessFs, BitFlags};

/// The variables the Vulkan build takes (design 3): the loader's, to find the driver; ggml's device list, the
/// person's way to narrow it (ADR 0023); the two layer switches the service sets; and the shader cache folder, named
/// to Mesa and to NVIDIA's driver (design 8). The CPU builds take none.
pub const VULKAN_ENVIRONMENT: &[&str] = &[
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "VK_DRIVER_FILES",
    "VK_ICD_FILENAMES",
    "VK_ADD_DRIVER_FILES",
    "GGML_VK_VISIBLE_DEVICES",
    "VK_LOADER_LAYERS_DISABLE",
    "VK_LOADER_LAYERS_ENABLE",
    "MESA_SHADER_CACHE_DIR",
    "__GL_SHADER_DISK_CACHE_PATH",
];

/// The variables this build takes.
pub fn allowed_environment() -> &'static [&'static str] {
    if cfg!(feature = "vulkan") {
        VULKAN_ENVIRONMENT
    } else {
        &[]
    }
}

/// One Landlock rule: beneath `path`, `access`. A required row that cannot be opened refuses to run (condition L3);
/// an optional one is left out, as for a folder this system does not have.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub path: PathBuf,
    pub access: BitFlags<AccessFs>,
    pub required: bool,
}

/// What the worker sees before Landlock, which the rows are built from.
#[derive(Debug, Clone, Default)]
pub struct Seen {
    /// Its environment: only [`VULKAN_ENVIRONMENT`]'s names, as the environment check made sure.
    pub environment: Vec<(String, String)>,
    /// The names in `/dev/dri`, in `/dev` and in `/sys/devices`.
    pub dev_dri: Vec<String>,
    pub dev: Vec<String>,
    pub sys_devices: Vec<String>,
}

impl Seen {
    /// What this machine has.
    pub fn now() -> Seen {
        let names = |dir: &str| -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|e| e.file_name().to_str().map(str::to_owned))
                .collect();
            names.sort();
            names
        };
        Seen {
            environment: std::env::vars_os()
                .filter_map(|(n, v)| Some((n.into_string().ok()?, v.into_string().ok()?)))
                .collect(),
            dev_dri: names("/dev/dri"),
            dev: names("/dev"),
            sys_devices: names("/sys/devices"),
        }
    }

    fn var(&self, name: &str) -> Option<&str> {
        self.environment
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    }

    /// The entries of a `:`-separated path list, absolute ones only (a relative one would be the worker's working
    /// folder, `/`).
    fn paths(&self, name: &str) -> Vec<PathBuf> {
        self.var(name)
            .into_iter()
            .flat_map(|v| v.split(':'))
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p != Path::new("/"))
            .collect()
    }
}

/// Read files and list folders.
fn read_tree() -> BitFlags<AccessFs> {
    AccessFs::ReadFile | AccessFs::ReadDir
}

/// A render node or an NVIDIA device file: read, write and `ioctl` (ABI 5).
fn device() -> BitFlags<AccessFs> {
    AccessFs::ReadFile | AccessFs::WriteFile | AccessFs::IoctlDev
}

/// The shader cache folder (design 4, 8): read and write files, list folders, make regular files and folders, remove
/// both, truncate; never a link, FIFO, socket or device node, and no `REFER` (no rename or link across folders).
pub fn shader_cache_access() -> BitFlags<AccessFs> {
    AccessFs::ReadFile
        | AccessFs::WriteFile
        | AccessFs::ReadDir
        | AccessFs::MakeReg
        | AccessFs::MakeDir
        | AccessFs::RemoveFile
        | AccessFs::RemoveDir
        | AccessFs::Truncate
}

/// The system library folders a driver `dlopen`s its own dependencies from: the FHS ones and NixOS's.
const LIBRARIES: &[&str] = &[
    "/usr/lib",
    "/usr/lib32",
    "/usr/lib64",
    "/usr/libx32",
    "/lib",
    "/lib32",
    "/lib64",
    "/libx32",
    "/nix/store",
    "/run/opengl-driver",
    "/run/opengl-driver-32",
];

/// The Vulkan build's rows besides the models folder (design 4's table), for what `seen` shows and the shader cache
/// folder `cache`. A machine with no render node cannot run it (condition L3).
pub fn rows(seen: &Seen, cache: &Path) -> Result<Vec<Row>, String> {
    let optional = |path: PathBuf, access| Row {
        path,
        access,
        required: false,
    };
    let required = |path: PathBuf, access| Row {
        path,
        access,
        required: true,
    };
    let mut rows = Vec::new();
    // The loader's manifest folders, `<dir>/vulkan` for each entry (never the entry itself, which can be in the home
    // folder), with the defaults the loader uses when the variables are unset.
    let mut manifests = vec![
        PathBuf::from("/usr/share/vulkan"),
        PathBuf::from("/etc/vulkan"),
    ];
    for (name, default) in [
        ("XDG_DATA_DIRS", "/usr/local/share:/usr/share"),
        ("XDG_CONFIG_DIRS", "/etc/xdg"),
    ] {
        // Unset or empty: the loader's defaults, as the loader does.
        let dirs = if seen.var(name).is_some_and(|v| !v.is_empty()) {
            seen.paths(name)
        } else {
            default.split(':').map(PathBuf::from).collect()
        };
        manifests.extend(dirs.into_iter().map(|d| d.join("vulkan")));
    }
    // The person's own driver manifests, files or folders (design 3).
    for name in ["VK_DRIVER_FILES", "VK_ICD_FILENAMES", "VK_ADD_DRIVER_FILES"] {
        manifests.extend(seen.paths(name));
    }
    let mut seen_paths = std::collections::BTreeSet::new();
    for path in manifests {
        if seen_paths.insert(path.clone()) {
            rows.push(optional(path, read_tree()));
        }
    }
    for lib in LIBRARIES {
        rows.push(optional(PathBuf::from(lib), read_tree()));
    }
    rows.push(optional(
        PathBuf::from("/etc/ld.so.cache"),
        AccessFs::ReadFile.into(),
    ));
    for sys in ["/sys/dev/char", "/sys/bus/pci", "/sys/devices/system/cpu"] {
        rows.push(optional(PathBuf::from(sys), read_tree()));
    }
    for pci in seen.sys_devices.iter().filter(|n| n.starts_with("pci")) {
        rows.push(optional(Path::new("/sys/devices").join(pci), read_tree()));
    }
    rows.push(optional(
        PathBuf::from("/etc/drirc"),
        AccessFs::ReadFile.into(),
    ));
    rows.push(optional(PathBuf::from("/usr/share/drirc.d"), read_tree()));
    // `/dev/dri` itself, listed by libdrm; its render nodes, never `card*`.
    rows.push(optional(
        PathBuf::from("/dev/dri"),
        AccessFs::ReadDir.into(),
    ));
    let render: Vec<&String> = seen.dev_dri.iter().filter(|n| is_render_node(n)).collect();
    if render.is_empty() {
        return Err("it finds no GPU render node in /dev/dri".into());
    }
    for node in render {
        rows.push(required(Path::new("/dev/dri").join(node), device()));
    }
    // NVIDIA's device files where they exist; never `nvidia-modeset` (the display) nor `nvidia-caps`.
    for name in seen.dev.iter().filter(|n| is_nvidia_device(n)) {
        rows.push(required(Path::new("/dev").join(name), device()));
    }
    rows.push(required(cache.to_owned(), shader_cache_access()));
    Ok(rows)
}

fn is_render_node(name: &str) -> bool {
    name.strip_prefix("renderD")
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

fn is_nvidia_device(name: &str) -> bool {
    name == "nvidiactl"
        || name == "nvidia-uvm"
        || name
            .strip_prefix("nvidia")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(env: &[(&str, &str)]) -> Seen {
        Seen {
            environment: env
                .iter()
                .map(|(n, v)| ((*n).to_owned(), (*v).to_owned()))
                .collect(),
            dev_dri: ["by-path", "card0", "card1", "renderD128", "renderD129"]
                .map(String::from)
                .to_vec(),
            dev: [
                "null",
                "nvidia0",
                "nvidiactl",
                "nvidia-modeset",
                "nvidia-uvm",
                "nvidia-caps",
            ]
            .map(String::from)
            .to_vec(),
            sys_devices: ["pci0000:00", "platform", "system", "virtual"]
                .map(String::from)
                .to_vec(),
        }
    }

    fn row<'a>(rows: &'a [Row], path: &str) -> Option<&'a Row> {
        rows.iter().find(|r| r.path == Path::new(path))
    }

    #[test]
    fn the_manifest_folders_are_each_entrys_vulkan_folder_never_the_entry() {
        let rows = super::rows(
            &seen(&[
                (
                    "XDG_DATA_DIRS",
                    "/home/me/.nix-profile/share:/run/current-system/sw/share:rel",
                ),
                ("XDG_CONFIG_DIRS", "/etc/xdg"),
                ("VK_ADD_DRIVER_FILES", "/opt/driver/icd.json"),
            ]),
            Path::new("/cache/earful/shader-cache/1.0.0"),
        )
        .unwrap();
        for path in [
            "/usr/share/vulkan",
            "/etc/vulkan",
            "/home/me/.nix-profile/share/vulkan",
            "/run/current-system/sw/share/vulkan",
            "/etc/xdg/vulkan",
            "/opt/driver/icd.json",
        ] {
            let r = row(&rows, path).unwrap_or_else(|| panic!("{path}: {rows:#?}"));
            assert_eq!((r.access, r.required), (read_tree(), false), "{path}");
        }
        assert!(row(&rows, "/home/me/.nix-profile/share").is_none());
        assert!(rows.iter().all(|r| r.path.is_absolute()), "{rows:#?}");
        // Without the variables, or with them empty, the loader's defaults.
        for env in [
            &[][..],
            &[("XDG_DATA_DIRS", ""), ("XDG_CONFIG_DIRS", "")][..],
        ] {
            let rows = rows_for(env);
            assert!(row(&rows, "/usr/local/share/vulkan").is_some(), "{env:?}");
            assert!(row(&rows, "/etc/xdg/vulkan").is_some(), "{env:?}");
        }
    }

    fn rows_for(env: &[(&str, &str)]) -> Vec<Row> {
        rows(&seen(env), Path::new("/cache/earful/shader-cache/1.0.0")).unwrap()
    }

    #[test]
    fn render_nodes_are_required_and_card_nodes_never_allowed() {
        let rows = rows_for(&[]);
        for node in ["/dev/dri/renderD128", "/dev/dri/renderD129"] {
            assert_eq!(
                row(&rows, node).map(|r| (r.access, r.required)),
                Some((device(), true))
            );
        }
        assert!(row(&rows, "/dev/dri/card0").is_none());
        let dri = row(&rows, "/dev/dri").unwrap();
        assert_eq!(
            dri.access,
            BitFlags::from(AccessFs::ReadDir),
            "the folder is only listed"
        );
        let mut none = seen(&[]);
        none.dev_dri = vec!["card0".into()];
        let error = super::rows(&none, Path::new("/c")).unwrap_err();
        assert!(error.contains("render node"), "{error}");
    }

    #[test]
    fn nvidias_device_files_but_not_the_display_or_caps() {
        let rows = rows_for(&[]);
        for name in ["/dev/nvidia0", "/dev/nvidiactl", "/dev/nvidia-uvm"] {
            assert_eq!(row(&rows, name).map(|r| r.access), Some(device()), "{name}");
        }
        assert!(row(&rows, "/dev/nvidia-modeset").is_none());
        assert!(row(&rows, "/dev/nvidia-caps").is_none());
        assert!(row(&rows, "/dev/null").is_none());
    }

    #[test]
    fn the_shader_cache_may_hold_files_and_folders_but_no_links_or_devices() {
        let rows = rows_for(&[]);
        let cache = row(&rows, "/cache/earful/shader-cache/1.0.0").unwrap();
        assert!(cache.required);
        for refused in [
            AccessFs::MakeSym,
            AccessFs::MakeFifo,
            AccessFs::MakeSock,
            AccessFs::MakeBlock,
            AccessFs::MakeChar,
            AccessFs::Refer,
            AccessFs::Execute,
            AccessFs::IoctlDev,
        ] {
            assert!(!cache.access.contains(refused), "{refused:?}");
        }
        assert!(
            cache
                .access
                .contains(AccessFs::MakeReg | AccessFs::RemoveFile | AccessFs::Truncate)
        );
    }

    #[test]
    fn the_rest_is_read_only_and_never_the_home_folder() {
        let rows = rows_for(&[("XDG_DATA_DIRS", "/home/me/.local/share")]);
        for r in &rows {
            if r.access.contains(AccessFs::WriteFile) {
                assert!(
                    r.path.starts_with("/dev") || r.path.starts_with("/cache"),
                    "{r:?}"
                );
            }
            assert!(!r.access.contains(AccessFs::Execute), "{r:?}");
        }
        assert!(row(&rows, "/sys/devices/pci0000:00").is_some());
        assert!(row(&rows, "/sys/devices/platform").is_none());
        assert!(row(&rows, "/nix/store").is_some() && row(&rows, "/usr/lib").is_some());
        assert!(
            !rows
                .iter()
                .any(|r| r.path == Path::new("/home/me/.local/share"))
        );
    }

    #[test]
    fn only_the_vulkan_build_takes_variables() {
        assert_eq!(allowed_environment().is_empty(), !cfg!(feature = "vulkan"));
        assert!(VULKAN_ENVIRONMENT.contains(&"VK_ICD_FILENAMES"));
        for name in [
            "LD_PRELOAD",
            "LD_LIBRARY_PATH",
            "HOME",
            "TRANSCRIBE_LOG",
            "XDG_RUNTIME_DIR",
        ] {
            assert!(!VULKAN_ENVIRONMENT.contains(&name), "{name}");
        }
    }
}
