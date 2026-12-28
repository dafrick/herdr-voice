//! Where the service finds its worker (isolate-speech-engine design 9): relative to its own executable, never through
//! `PATH` or a variable. Test builds may name another ([`Setup`](super::Setup)'s `binary`).

use std::path::{Path, PathBuf};

/// The worker's file name. Only the baseline build for now; choosing the v3 or Vulkan build is task 4.3.
pub const WORKER: &str = "earful-transcribe";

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
    let places = candidates(exe);
    places.iter().find(|p| p.is_file()).cloned().ok_or_else(|| {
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
