//! Where the service finds its worker (isolate-speech-engine design 9): relative to its own executable, never through
//! `PATH` or a variable, with the v3 and Vulkan builds from the same folder ([`installed`]). Test builds may name others
//! ([`Setup`](super::Setup)'s `start`).

use std::path::{Path, PathBuf};

use crate::variant::Variant;

/// The baseline worker's file name; the others add their variant's name ([`file_name`]).
pub const WORKER: &str = "earful-transcribe";

/// The file of each worker build: `earful-transcribe`, `earful-transcribe-v3` (x86_64 only) and
/// `earful-transcribe-vulkan` (design 9).
pub fn file_name(variant: Variant) -> &'static str {
    match variant {
        Variant::Baseline => WORKER,
        Variant::V3 => "earful-transcribe-v3",
        Variant::Vulkan => "earful-transcribe-vulkan",
    }
}

/// The worker builds found in one folder: the baseline always, the others if that folder has them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Installed {
    baseline: PathBuf,
    v3: Option<PathBuf>,
    vulkan: Option<PathBuf>,
    needs_list: bool,
}

impl Installed {
    /// The file of `variant`, if this install has it.
    pub fn path(&self, variant: Variant) -> Option<&Path> {
        match variant {
            Variant::Baseline => Some(&self.baseline),
            Variant::V3 => self.v3.as_deref(),
            Variant::Vulkan => self.vulkan.as_deref(),
        }
    }

    /// The folder the builds are in.
    pub fn folder(&self) -> &Path {
        self.baseline.parent().unwrap_or(Path::new("/"))
    }

    /// Whether the folder must hold the builds' hash list ([`super::pin::LIST`]): in the release tarball's and the
    /// Nix package's layouts; not in the development layout, the worker next to `earful` (design 5).
    pub fn needs_list(&self) -> bool {
        self.needs_list
    }
}

/// The worker builds for the service at `exe`: the folder [`locate`] finds the baseline in, and the v3 and Vulkan
/// builds there, never from another layout, so a stray build of another install is not mixed in.
pub fn installed(exe: &Path) -> Result<Installed, String> {
    let (baseline, layout) = find(exe)?;
    let beside = |variant| {
        let path = baseline.with_file_name(file_name(variant));
        path.is_file().then_some(path)
    };
    Ok(Installed {
        v3: beside(Variant::V3),
        vulkan: beside(Variant::Vulkan),
        baseline,
        // The last of `candidates` is the development layout.
        needs_list: layout + 1 < candidates(exe).len(),
    })
}

/// The places a worker is looked for, in order, for the service at `exe`: `libexec/` next to it (the release
/// tarball), `../libexec/earful/` (the Nix package and FHS installs), and its own folder (Cargo's `target/<profile>/`
/// and `cargo install`).
pub fn candidates(exe: &Path) -> Vec<PathBuf> {
    let Some(dir) = exe.parent() else {
        return vec![];
    };
    vec![
        dir.join("libexec").join(WORKER),
        dir.join("..").join("libexec").join("earful").join(WORKER),
        dir.join(WORKER),
    ]
}

/// The first of [`candidates`] that is a file, or a message naming where it was looked for.
pub fn locate(exe: &Path) -> Result<PathBuf, String> {
    find(exe).map(|(path, _)| path)
}

/// [`locate`], with the index in [`candidates`] of the layout it was found in.
fn find(exe: &Path) -> Result<(PathBuf, usize), String> {
    let places = candidates(exe);
    places
        .iter()
        .enumerate()
        .find(|(_, p)| p.is_file())
        .map(|(i, p)| (p.clone(), i))
        .ok_or_else(|| {
            let looked: Vec<String> = places.iter().map(|p| p.display().to_string()).collect();
            format!("{WORKER} is missing (looked for {})", looked.join(", "))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::Scratch;

    fn place(dir: &Path, path: &str) -> PathBuf {
        let file = dir.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "").unwrap();
        file
    }

    #[test]
    fn each_layout_is_found_in_its_order() {
        // The release tarball: `earful` and `libexec/earful-transcribe`.
        let tarball = Scratch::new("earful-locate-tarball");
        let found = place(&tarball, "libexec/earful-transcribe");
        place(&tarball, "earful-transcribe");
        assert_eq!(locate(&tarball.join("earful")), Ok(found));
        // The Nix package: `bin/earful` and `libexec/earful/earful-transcribe`.
        let nix = Scratch::new("earful-locate-nix");
        let found = place(&nix, "libexec/earful/earful-transcribe");
        place(&nix, "bin/earful-transcribe");
        assert_eq!(
            locate(&nix.join("bin/earful")),
            Ok(nix.join("bin/../libexec/earful/earful-transcribe"))
        );
        assert!(found.is_file());
        // A development build: both in `target/debug/`.
        let cargo = Scratch::new("earful-locate-cargo");
        let found = place(&cargo, "earful-transcribe");
        assert_eq!(locate(&cargo.join("earful")), Ok(found));
    }

    #[test]
    fn the_other_builds_come_from_the_folder_the_baseline_was_found_in() {
        // The release tarball has all three; a stray Vulkan build in the service's own folder is not taken.
        let tarball = Scratch::new("earful-locate-builds");
        let baseline = place(&tarball, "libexec/earful-transcribe");
        let v3 = place(&tarball, "libexec/earful-transcribe-v3");
        let vulkan = place(&tarball, "libexec/earful-transcribe-vulkan");
        place(&tarball, "earful-transcribe-vulkan");
        let found = installed(&tarball.join("earful")).unwrap();
        assert_eq!(found.path(Variant::Baseline), Some(baseline.as_path()));
        assert_eq!(found.path(Variant::V3), Some(v3.as_path()));
        assert_eq!(found.path(Variant::Vulkan), Some(vulkan.as_path()));
        // The Nix package without Vulkan: the baseline only.
        let nix = Scratch::new("earful-locate-builds-nix");
        place(&nix, "libexec/earful/earful-transcribe");
        place(&nix, "bin/earful");
        let found = installed(&nix.join("bin/earful")).unwrap();
        assert!(found.path(Variant::Baseline).is_some());
        assert_eq!(
            (found.path(Variant::V3), found.path(Variant::Vulkan)),
            (None, None)
        );
        // Without a baseline nothing is taken, whatever else is there.
        let odd = Scratch::new("earful-locate-builds-odd");
        place(&odd, "libexec/earful-transcribe-vulkan");
        let error = installed(&odd.join("earful")).unwrap_err();
        assert!(error.starts_with("earful-transcribe is missing"), "{error}");
    }

    #[test]
    fn the_release_and_nix_layouts_need_the_hash_list_and_the_development_layout_not() {
        let tarball = Scratch::new("earful-locate-list-tarball");
        place(&tarball, "libexec/earful-transcribe");
        let found = installed(&tarball.join("earful")).unwrap();
        assert!(found.needs_list());
        assert_eq!(found.folder(), tarball.join("libexec"));
        let nix = Scratch::new("earful-locate-list-nix");
        place(&nix, "libexec/earful/earful-transcribe");
        place(&nix, "bin/earful");
        assert!(installed(&nix.join("bin/earful")).unwrap().needs_list());
        let cargo = Scratch::new("earful-locate-list-cargo");
        place(&cargo, "earful-transcribe");
        let found = installed(&cargo.join("earful")).unwrap();
        assert!(!found.needs_list());
        assert_eq!(found.folder(), &*cargo);
    }

    #[test]
    fn each_build_has_its_file_name() {
        assert_eq!(file_name(Variant::Baseline), "earful-transcribe");
        assert_eq!(file_name(Variant::V3), "earful-transcribe-v3");
        assert_eq!(file_name(Variant::Vulkan), "earful-transcribe-vulkan");
    }

    #[test]
    fn a_missing_worker_is_named_with_where_it_was_looked_for() {
        let empty = Scratch::new("earful-locate-none");
        let error = locate(&empty.join("earful")).unwrap_err();
        assert!(error.starts_with("earful-transcribe is missing"), "{error}");
        assert!(
            error.contains(
                &empty
                    .join("libexec/earful-transcribe")
                    .display()
                    .to_string()
            )
        );
        // A folder by that name is not a worker.
        std::fs::create_dir_all(empty.join("earful-transcribe")).unwrap();
        assert!(locate(&empty.join("earful")).is_err());
    }
}
