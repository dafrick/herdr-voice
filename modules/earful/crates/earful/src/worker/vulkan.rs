//! What the service gives the Vulkan worker (isolate-speech-engine design 3, 8): its environment, and the shader
//! cache folder of this Earful version, which the service owns, clears and caps. The CPU builds get neither.

use std::ffi::OsString;
use std::io;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// The service's variables the Vulkan worker gets, as they are (design 3): the loader's, to find the driver, and
/// ggml's device list, the person's way to narrow it (ADR 0023). Nothing else of the service's environment, so no
/// `TRANSCRIBE_*`, `LD_*`, `HOME`, `XDG_RUNTIME_DIR` or D-Bus variable reaches the engine.
pub const PASSED: &[&str] = &[
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "VK_DRIVER_FILES",
    "VK_ICD_FILENAMES",
    "VK_ADD_DRIVER_FILES",
    "GGML_VK_VISIBLE_DEVICES",
];

/// The Vulkan worker's environment: [`PASSED`] from `service` (the service's own variables), every implicit layer
/// off but Mesa's device selection, which sets the device order the GPU choice relies on (design 4a), and the shader
/// cache folder `cache`, named to Mesa and to NVIDIA's driver (design 8).
pub fn environment(
    service: impl Fn(&str) -> Option<OsString>,
    cache: &Path,
) -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = PASSED
        .iter()
        .filter_map(|name| Some((OsString::from(name), service(name)?)))
        .collect();
    env.extend([
        ("VK_LOADER_LAYERS_DISABLE".into(), "~implicit~".into()),
        (
            "VK_LOADER_LAYERS_ENABLE".into(),
            "VK_LAYER_MESA_device_select".into(),
        ),
        ("MESA_SHADER_CACHE_DIR".into(), cache.into()),
        ("__GL_SHADER_DISK_CACHE_PATH".into(), cache.into()),
    ]);
    env
}

/// Above this the folder is cleared before the next Vulkan worker starts (the spike's cache for `base.en` was
/// 2.6 MiB), so a worker cannot fill the disk across restarts.
pub const CACHE_CAP: u64 = 64 * 1024 * 1024;

/// And above this many entries (files and folders; the drivers wrote 126 for `tiny` on two GPUs), so a worker cannot
/// fill the disk's inodes either.
pub const CACHE_FILES: u64 = 10_000;

/// `$XDG_CACHE_HOME`, or `~/.cache`; `None` when neither is an absolute path.
pub fn cache_home() -> Option<PathBuf> {
    let absolute = |name: &str| {
        let path = PathBuf::from(std::env::var_os(name)?);
        path.is_absolute().then_some(path)
    };
    absolute("XDG_CACHE_HOME").or_else(|| absolute("HOME").map(|home| home.join(".cache")))
}

/// The shader cache folders, `<cache home>/earful/shader-cache/<version>/` (design 8). The version is in the path,
/// never in a file inside the folder, which the worker could rewrite.
#[derive(Debug, Clone)]
pub struct ShaderCache {
    root: PathBuf,
    version: String,
}

impl ShaderCache {
    /// The folders under `cache_home` for Earful `version`, which must be a plain name.
    pub fn new(cache_home: &Path, version: &str) -> io::Result<ShaderCache> {
        if version.is_empty() || version.contains('/') || version == "." || version == ".." {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("not a version for a folder name: {version:?}"),
            ));
        }
        Ok(ShaderCache {
            root: cache_home.join("earful").join("shader-cache"),
            version: version.to_owned(),
        })
    }

    /// This version's folder.
    pub fn folder(&self) -> PathBuf {
        self.root.join(&self.version)
    }

    /// Before a Vulkan worker starts: makes `earful/` and `shader-cache/` real folders (a link there is replaced,
    /// never followed), removes every other version's folder, clears this one when `clear` (after a GPU crash or a
    /// worker that failed before `ready`, a change of Whisper model, or before a model outside the catalogue), when it
    /// holds more than [`CACHE_CAP`] bytes or [`CACHE_FILES`] entries, or when it cannot be measured, and creates it,
    /// mode 0700. Its path.
    pub fn prepare(&self, clear: bool) -> io::Result<PathBuf> {
        if let Some(earful) = self.root.parent() {
            real_folder(earful)?;
        }
        real_folder(&self.root)?;
        for entry in std::fs::read_dir(&self.root)? {
            let entry = entry?;
            if entry.file_name() != self.version.as_str() {
                remove(&entry.path())?;
            }
        }
        let folder = self.folder();
        let over = |(bytes, entries): (u64, u64)| bytes > CACHE_CAP || entries > CACHE_FILES;
        // A tree it cannot measure (too deep for a path, unreadable) is cleared, so it cannot stop every later start.
        if clear || measure(&folder).is_none_or(over) {
            remove(&folder)?;
        }
        match std::fs::DirBuilder::new().mode(0o700).create(&folder) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
        // One left by anything but this code (a link, a file, other modes) is not trusted.
        let meta = std::fs::symlink_metadata(&folder)?;
        if !meta.is_dir() {
            remove(&folder)?;
            std::fs::DirBuilder::new().mode(0o700).create(&folder)?;
        } else if meta.permissions().mode() & 0o777 != 0o700 {
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(folder)
    }
}

/// Removes `path`, a folder with all beneath it or anything else, never following a link (`remove_dir_all` does not);
/// nothing there is no error.
fn remove(path: &Path) -> io::Result<()> {
    let result = match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(e) => Err(e),
    };
    match result {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// `path` as a folder of its own: made mode 0700 if missing, and a link or anything else there removed first (the
/// link itself, never what it points at).
fn real_folder(path: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => return Ok(()),
        Ok(_) => remove(path)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    match std::fs::DirBuilder::new().mode(0o700).create(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // Its parent is missing: the cache home, which is the person's to have (a link there is theirs).
            std::fs::create_dir_all(path)
        }
        other => other,
    }
}

/// The bytes of the files beneath `path` and how many entries are beneath it, links not followed; `(0, 0)` when there
/// is nothing; `None` when it cannot be read whole. It stops once past either cap.
fn measure(path: &Path) -> Option<(u64, u64)> {
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some((0, 0)),
        Err(_) => None,
        Ok(meta) if !meta.is_dir() => Some((meta.len(), 0)),
        Ok(_) => {
            let (mut bytes, mut entries) = (0u64, 0u64);
            for entry in std::fs::read_dir(path).ok()? {
                let (b, e) = measure(&entry.ok()?.path())?;
                bytes = bytes.saturating_add(b);
                // The entry itself, and what is beneath it.
                entries = entries.saturating_add(1).saturating_add(e);
                if bytes > CACHE_CAP || entries > CACHE_FILES {
                    break;
                }
            }
            Some((bytes, entries))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::Scratch;

    #[test]
    fn the_worker_gets_the_loaders_variables_and_the_cache_and_nothing_else() {
        let service = |name: &str| match name {
            "XDG_DATA_DIRS" => Some(OsString::from("/usr/share")),
            "VK_ICD_FILENAMES" => Some("/opt/icd.json".into()),
            "LD_PRELOAD" | "LD_LIBRARY_PATH" | "HOME" | "TRANSCRIBE_LOG" | "XDG_RUNTIME_DIR" => {
                Some("x".into())
            }
            _ => None,
        };
        let env = environment(service, Path::new("/c/earful/shader-cache/1.0.0"));
        let names: Vec<&str> = env.iter().map(|(n, _)| n.to_str().unwrap()).collect();
        assert_eq!(
            names,
            [
                "XDG_DATA_DIRS",
                "VK_ICD_FILENAMES",
                "VK_LOADER_LAYERS_DISABLE",
                "VK_LOADER_LAYERS_ENABLE",
                "MESA_SHADER_CACHE_DIR",
                "__GL_SHADER_DISK_CACHE_PATH"
            ]
        );
        let value = |name: &str| env.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone());
        assert_eq!(value("VK_LOADER_LAYERS_DISABLE"), Some("~implicit~".into()));
        assert_eq!(
            value("MESA_SHADER_CACHE_DIR"),
            Some("/c/earful/shader-cache/1.0.0".into())
        );
    }

    #[test]
    fn the_worker_takes_exactly_the_variables_the_service_can_give() {
        // The worker refuses any variable outside its list, and one it takes that the service never gives is a list
        // out of step: both lists must be the same names.
        let given: std::collections::BTreeSet<String> =
            environment(|_| Some(OsString::from("/x")), Path::new("/c"))
                .into_iter()
                .map(|(name, _)| name.into_string().unwrap())
                .collect();
        let taken: std::collections::BTreeSet<String> = earful_transcribe::gpu::VULKAN_ENVIRONMENT
            .iter()
            .map(|name| name.to_string())
            .collect();
        assert_eq!(given, taken);
    }

    #[test]
    fn a_folder_per_version_mode_0700_and_other_versions_removed_without_following_links() {
        let home = Scratch::new("earful-shader-cache");
        let outside = home.join("outside.txt");
        std::fs::write(&outside, "keep").unwrap();
        let old = ShaderCache::new(&home, "0.9.0").unwrap();
        let old_folder = old.prepare(false).unwrap();
        std::fs::write(old_folder.join("program"), "old").unwrap();
        std::os::unix::fs::symlink(&outside, old_folder.join("link")).unwrap();
        let cache = ShaderCache::new(&home, "1.0.0").unwrap();
        let folder = cache.prepare(false).unwrap();
        assert_eq!(folder, home.join("earful/shader-cache/1.0.0"));
        let mode = std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        assert!(!old_folder.exists(), "another version's folder is removed");
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "keep");
        // Kept from one worker to the next of the same version.
        std::fs::write(folder.join("program"), "compiled").unwrap();
        cache.prepare(false).unwrap();
        assert!(folder.join("program").exists());
    }

    #[test]
    fn cleared_when_asked_or_over_the_cap() {
        let home = Scratch::new("earful-shader-cache");
        let cache = ShaderCache::new(&home, "1.0.0").unwrap();
        let folder = cache.prepare(false).unwrap();
        std::fs::write(folder.join("program"), "compiled").unwrap();
        cache.prepare(true).unwrap();
        assert!(!folder.join("program").exists(), "cleared after a crash");
        // A sparse file is as large as it says, for the cap.
        let big = std::fs::File::create(folder.join("big")).unwrap();
        big.set_len(CACHE_CAP + 1).unwrap();
        drop(big);
        cache.prepare(false).unwrap();
        assert!(!folder.join("big").exists(), "cleared over 64 MiB");
        std::fs::File::create(folder.join("small"))
            .unwrap()
            .set_len(CACHE_CAP / 2)
            .unwrap();
        cache.prepare(false).unwrap();
        assert!(folder.join("small").exists(), "kept under it");
    }

    #[test]
    fn a_link_or_a_file_in_its_place_is_replaced_by_a_folder_of_its_own() {
        let home = Scratch::new("earful-shader-cache");
        let elsewhere = home.join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let cache = ShaderCache::new(&home, "1.0.0").unwrap();
        std::fs::create_dir_all(home.join("earful/shader-cache")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, cache.folder()).unwrap();
        let folder = cache.prepare(false).unwrap();
        let meta = std::fs::symlink_metadata(&folder).unwrap();
        assert!(meta.is_dir() && !meta.file_type().is_symlink());
        assert!(elsewhere.exists(), "the link's target is left alone");
        // A folder with other modes is narrowed.
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        cache.prepare(false).unwrap();
        let mode = std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
    }

    #[test]
    fn a_link_at_earful_or_shader_cache_is_never_followed() {
        for at in ["earful", "earful/shader-cache"] {
            let home = Scratch::new("earful-shader-cache");
            let theirs = home.join("theirs");
            std::fs::create_dir(&theirs).unwrap();
            std::fs::write(theirs.join("keep"), "keep").unwrap();
            std::fs::create_dir(theirs.join("0.9.0")).unwrap();
            if at != "earful" {
                std::fs::create_dir(home.join("earful")).unwrap();
            }
            std::os::unix::fs::symlink(&theirs, home.join(at)).unwrap();
            let cache = ShaderCache::new(&home, "1.0.0").unwrap();
            let folder = cache.prepare(false).unwrap();
            for real in ["earful", "earful/shader-cache", "earful/shader-cache/1.0.0"] {
                let meta = std::fs::symlink_metadata(home.join(real)).unwrap();
                assert!(
                    meta.is_dir() && !meta.file_type().is_symlink(),
                    "{at}: {real}"
                );
            }
            assert_eq!(folder, home.join("earful/shader-cache/1.0.0"));
            // What the link pointed at is left alone.
            assert!(
                theirs.join("keep").exists() && theirs.join("0.9.0").exists(),
                "{at}"
            );
        }
    }

    #[test]
    fn a_tree_it_cannot_measure_is_cleared_not_kept() {
        use std::os::fd::AsRawFd;
        let home = Scratch::new("earful-shader-cache");
        let cache = ShaderCache::new(&home, "1.0.0").unwrap();
        let folder = cache.prepare(false).unwrap();
        // Folders nested past PATH_MAX, each made relative to the one above as a worker could: through the open
        // folder's `/proc/self/fd` entry, so no path given is long.
        let name = "d".repeat(200);
        let mut dir = std::fs::File::open(&folder).unwrap();
        for _ in 0..30 {
            let next = format!("/proc/self/fd/{}/{name}", dir.as_raw_fd());
            std::fs::create_dir(&next).unwrap();
            dir = std::fs::File::open(&next).unwrap();
        }
        drop(dir);
        assert_eq!(cache.prepare(false).unwrap(), folder);
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0, "cleared");
    }

    #[test]
    fn cleared_over_the_file_count_cap() {
        let home = Scratch::new("earful-shader-cache");
        let cache = ShaderCache::new(&home, "1.0.0").unwrap();
        let folder = cache.prepare(false).unwrap();
        for i in 0..CACHE_FILES {
            std::fs::File::create(folder.join(i.to_string())).unwrap();
        }
        cache.prepare(false).unwrap();
        assert!(folder.join("0").exists(), "kept at the cap");
        std::fs::File::create(folder.join("one more")).unwrap();
        cache.prepare(false).unwrap();
        assert!(!folder.join("0").exists(), "cleared past it");
    }

    #[test]
    fn a_version_must_be_a_plain_folder_name() {
        for version in ["", ".", "..", "1/../../x"] {
            assert!(
                ShaderCache::new(Path::new("/c"), version).is_err(),
                "{version:?}"
            );
        }
    }
}
