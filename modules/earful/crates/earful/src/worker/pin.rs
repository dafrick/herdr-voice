//! Pinned worker builds (isolate-speech-engine design 5, "Pinned builds"): the service runs only the worker builds
//! it was released with. Their SHA-256 are listed in [`LIST`], in sha256sum's form, in the folder they are found in
//! (`libexec/` in the release tarball, `$out/libexec/earful/` in the Nix package), written when the tarball is packed
//! or the package installed.
//!
//! [`pin`] opens each build once, following links to the real file, hashes what it opened and keeps it open: a start
//! runs the opened file ([`Opened::exec_path`]), so the file that runs is the one hashed, even if its path is changed
//! afterwards. Any problem refuses every build, naming the file: a broken install is reinstalled, not half used. The
//! development and `cargo install` layout (the worker next to `earful`) has no list: its builds run unpinned.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use sha2::{Digest, Sha256};

use super::locate::{Installed, WORKER, file_name};
use crate::variant::Variant;

/// The list of the worker builds' SHA-256, beside them.
pub const LIST: &str = "earful-transcribe.sha256";

/// A worker build, opened: what was hashed, and what runs.
#[derive(Debug, Clone)]
pub struct Opened {
    file: Arc<File>,
    path: PathBuf,
}

impl Opened {
    /// Where it was found.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The path that runs the opened file itself, in this process and the children it starts: what was hashed,
    /// whatever its path names now.
    pub fn exec_path(&self) -> PathBuf {
        PathBuf::from(format!("/proc/self/fd/{}", self.file.as_raw_fd()))
    }
}

/// The worker builds of an install, each opened, and whether they were checked against [`LIST`].
#[derive(Debug, Clone)]
pub struct Pinned {
    baseline: Opened,
    v3: Option<Opened>,
    vulkan: Option<Opened>,
    pinned: bool,
}

impl Pinned {
    /// The build of `variant`, if the install has it.
    pub fn build(&self, variant: Variant) -> Option<&Opened> {
        match variant {
            Variant::Baseline => Some(&self.baseline),
            Variant::V3 => self.v3.as_ref(),
            Variant::Vulkan => self.vulkan.as_ref(),
        }
    }

    /// The baseline build, which every install has.
    pub fn baseline(&self) -> &Opened {
        &self.baseline
    }

    /// Whether the builds were checked against [`LIST`] (false only in the development layout).
    pub fn pinned(&self) -> bool {
        self.pinned
    }
}

/// Whether `name` is a worker build's file name: `earful-transcribe`, or it with `-<variant>`.
pub(super) fn is_build(name: &str) -> bool {
    name == WORKER
        || name
            .strip_prefix(WORKER)
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(|variant| {
                !variant.is_empty()
                    && variant
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            })
}

/// Reads [`LIST`]: file name to SHA-256 (lowercase hex).
fn parse(text: &str) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    for (i, line) in text.lines().enumerate() {
        let n = i + 1;
        let Some((sha, name)) = line.split_once("  ") else {
            return Err(format!("line {n} is not \"<sha256>  <file>\""));
        };
        if sha.len() != 64
            || !sha
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(format!("line {n} is not \"<sha256>  <file>\""));
        }
        if !is_build(name) {
            return Err(format!(
                "line {n} names {name:?}, which is not a worker build"
            ));
        }
        if out.insert(name.to_owned(), sha.to_owned()).is_some() {
            return Err(format!("{name} is listed twice"));
        }
    }
    Ok(out)
}

/// The SHA-256 of what `file` holds, as lowercase hex.
fn hash(mut file: &File) -> std::io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn open(path: &Path) -> std::io::Result<Opened> {
    Ok(Opened {
        file: Arc::new(File::open(path)?),
        path: path.to_path_buf(),
    })
}

/// The one build at `path`, opened and not checked against any list: a test-mode build's worker named by
/// [`crate::session::testmode::WORKER_VAR`].
#[cfg(feature = "test-mode")]
pub fn unpinned(path: &Path) -> Result<Pinned, String> {
    Ok(Pinned {
        baseline: open(path).map_err(|e| format!("cannot open {} ({e})", path.display()))?,
        v3: None,
        vulkan: None,
        pinned: false,
    })
}

/// The builds of `installed`, opened, and checked against [`LIST`] beside them when there is one; or why the install
/// is broken, which refuses every build. Only the development layout may have no list.
pub fn pin(installed: &Installed) -> Result<Pinned, String> {
    let dir = installed.folder();
    let list = dir.join(LIST);
    let listed = match std::fs::read_to_string(&list) {
        Ok(text) => Some(parse(&text).map_err(|e| format!("{}: {e}", list.display()))?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !installed.needs_list() => None,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("{} is missing", list.display()));
        }
        Err(e) => return Err(format!("cannot read {} ({e})", list.display())),
    };
    let Some(listed) = listed else {
        let opened =
            |path: &Path| open(path).map_err(|e| format!("cannot open {} ({e})", path.display()));
        let other = |variant| installed.path(variant).map(opened).transpose();
        return Ok(Pinned {
            baseline: opened(dir.join(WORKER).as_path())?,
            v3: other(Variant::V3)?,
            vulkan: other(Variant::Vulkan)?,
            pinned: false,
        });
    };
    // Every worker build in the folder is listed: one the release did not ship is no build to choose from.
    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("cannot list {} ({e})", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("cannot list {} ({e})", dir.display()))?;
        let name = entry.file_name();
        if let Some(name) = name.to_str()
            && is_build(name)
            && !listed.contains_key(name)
        {
            return Err(format!(
                "{} is not listed in {LIST}",
                dir.join(name).display()
            ));
        }
    }
    let mut opened = BTreeMap::new();
    for (name, sha) in &listed {
        let path = dir.join(name);
        let build = match open(&path) {
            Ok(build) => build,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(format!(
                    "{} is listed in {LIST} but missing",
                    path.display()
                ));
            }
            Err(e) => return Err(format!("cannot open {} ({e})", path.display())),
        };
        let got = hash(&build.file).map_err(|e| format!("cannot read {} ({e})", path.display()))?;
        if &got != sha {
            return Err(format!(
                "{} is not the build Earful was released with",
                path.display()
            ));
        }
        opened.insert(name.clone(), build);
    }
    let mut take = |variant| opened.remove(file_name(variant));
    Ok(Pinned {
        baseline: take(Variant::Baseline)
            .ok_or_else(|| format!("{} does not list {WORKER}", list.display()))?,
        v3: take(Variant::V3),
        vulkan: take(Variant::Vulkan),
        pinned: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::Scratch;
    use crate::worker::installed;

    const A: &[u8] = b"\x7fELF baseline";
    const B: &[u8] = b"\x7fELF vulkan";

    fn sha(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    /// A release tarball's layout: `earful`, and in `libexec/` the builds `files` and the list `lines`.
    fn tarball(name: &str, files: &[(&str, &[u8])], lines: Option<&[(&str, &[u8])]>) -> Scratch {
        let dir = Scratch::new(name);
        std::fs::create_dir_all(dir.join("libexec")).unwrap();
        for (file, bytes) in files {
            std::fs::write(dir.join("libexec").join(file), bytes).unwrap();
        }
        if let Some(lines) = lines {
            let text: String = lines
                .iter()
                .map(|(file, bytes)| format!("{}  {file}\n", sha(bytes)))
                .collect();
            std::fs::write(dir.join("libexec").join(LIST), text).unwrap();
        }
        dir
    }

    fn pinned(dir: &Path) -> Result<Pinned, String> {
        pin(&installed(&dir.join("earful")).unwrap())
    }

    fn read(path: &Path) -> Vec<u8> {
        std::fs::read(path).unwrap()
    }

    #[test]
    fn the_listed_builds_are_opened_and_run_as_hashed() {
        let both = [("earful-transcribe", A), ("earful-transcribe-vulkan", B)];
        let dir = tarball("earful-pin-ok", &both, Some(&both));
        let pinned = pinned(&dir).unwrap();
        assert!(pinned.pinned());
        assert_eq!(
            read(&pinned.build(Variant::Baseline).unwrap().exec_path()),
            A
        );
        assert_eq!(read(&pinned.build(Variant::Vulkan).unwrap().exec_path()), B);
        assert!(pinned.build(Variant::V3).is_none());
        assert_eq!(
            pinned.build(Variant::Vulkan).unwrap().path(),
            dir.join("libexec/earful-transcribe-vulkan")
        );
    }

    #[test]
    fn a_build_replaced_after_it_was_hashed_does_not_run() {
        let one = [("earful-transcribe", A)];
        let dir = tarball("earful-pin-swap", &one, Some(&one));
        let pinned = pinned(&dir).unwrap();
        // Another file renamed over the path, as anyone who can write the folder could: the opened one still runs.
        let other = dir.join("other");
        std::fs::write(&other, b"\x7fELF someone else's").unwrap();
        std::fs::rename(&other, dir.join("libexec/earful-transcribe")).unwrap();
        assert_eq!(
            read(&pinned.build(Variant::Baseline).unwrap().exec_path()),
            A
        );
    }

    #[test]
    fn a_release_layout_without_the_list_is_broken() {
        let dir = tarball("earful-pin-no-list", &[("earful-transcribe", A)], None);
        let error = pinned(&dir).unwrap_err();
        assert_eq!(
            error,
            format!("{} is missing", dir.join("libexec").join(LIST).display())
        );
        // The Nix package's layout too.
        let nix = Scratch::new("earful-pin-no-list-nix");
        std::fs::create_dir_all(nix.join("libexec/earful")).unwrap();
        std::fs::create_dir_all(nix.join("bin")).unwrap();
        std::fs::write(nix.join("libexec/earful/earful-transcribe"), A).unwrap();
        let error = pin(&installed(&nix.join("bin/earful")).unwrap()).unwrap_err();
        assert!(error.ends_with(&format!("{LIST} is missing")), "{error}");
    }

    #[test]
    fn a_listed_build_that_is_missing_breaks_every_build() {
        let dir = tarball(
            "earful-pin-missing",
            &[("earful-transcribe", A)],
            Some(&[("earful-transcribe", A), ("earful-transcribe-vulkan", B)]),
        );
        let error = pinned(&dir).unwrap_err();
        assert_eq!(
            error,
            format!(
                "{} is listed in {LIST} but missing",
                dir.join("libexec/earful-transcribe-vulkan").display()
            )
        );
    }

    #[test]
    fn a_changed_build_breaks_every_build() {
        let dir = tarball(
            "earful-pin-changed",
            &[
                ("earful-transcribe", A),
                ("earful-transcribe-vulkan", b"\x7fELF changed"),
            ],
            Some(&[("earful-transcribe", A), ("earful-transcribe-vulkan", B)]),
        );
        let error = pinned(&dir).unwrap_err();
        assert_eq!(
            error,
            format!(
                "{} is not the build Earful was released with",
                dir.join("libexec/earful-transcribe-vulkan").display()
            )
        );
    }

    #[test]
    fn a_build_the_list_does_not_name_breaks_every_build() {
        let dir = tarball(
            "earful-pin-unlisted",
            &[("earful-transcribe", A), ("earful-transcribe-v3", B)],
            Some(&[("earful-transcribe", A)]),
        );
        let error = pinned(&dir).unwrap_err();
        assert_eq!(
            error,
            format!(
                "{} is not listed in {LIST}",
                dir.join("libexec/earful-transcribe-v3").display()
            )
        );
        // Other files beside them are no builds: the service's own variants, the list itself.
        let dir = tarball(
            "earful-pin-others",
            &[("earful-transcribe", A), ("earful-v3", B)],
            Some(&[("earful-transcribe", A)]),
        );
        assert!(pinned(&dir).is_ok());
    }

    #[test]
    fn a_link_to_a_listed_build_is_followed_and_its_file_hashed() {
        let dir = tarball("earful-pin-link", &[], Some(&[("earful-transcribe", A)]));
        let real = dir.join("real");
        std::fs::write(&real, A).unwrap();
        std::os::unix::fs::symlink(&real, dir.join("libexec/earful-transcribe")).unwrap();
        let pinned = pinned(&dir).unwrap();
        assert_eq!(
            read(&pinned.build(Variant::Baseline).unwrap().exec_path()),
            A
        );
        // A link to another file is that file: not the build.
        std::fs::write(&real, B).unwrap();
        let error = pin(&installed(&dir.join("earful")).unwrap()).unwrap_err();
        assert!(
            error.ends_with("is not the build Earful was released with"),
            "{error}"
        );
    }

    #[test]
    fn a_list_that_is_not_sha256sums_of_builds_is_refused() {
        for (text, why) in [
            ("abc  earful-transcribe\n".to_owned(), "line 1 is not"),
            (format!("{}  ../earful\n", sha(A)), "not a worker build"),
            (
                format!(
                    "{}  earful-transcribe\n{}  earful-transcribe\n",
                    sha(A),
                    sha(A)
                ),
                "listed twice",
            ),
            (format!("{} earful-transcribe\n", sha(A)), "line 1 is not"),
            (
                format!("{}  earful-transcribe\n", sha(A).to_uppercase()),
                "line 1 is not",
            ),
        ] {
            let dir = tarball("earful-pin-bad-list", &[("earful-transcribe", A)], None);
            std::fs::write(dir.join("libexec").join(LIST), &text).unwrap();
            let error = pinned(&dir).unwrap_err();
            assert!(error.contains(why), "{text:?}: {error}");
        }
    }

    #[test]
    fn a_list_that_cannot_be_read_breaks_every_build() {
        // Not UTF-8.
        let dir = tarball("earful-pin-not-utf8", &[("earful-transcribe", A)], None);
        std::fs::write(
            dir.join("libexec").join(LIST),
            b"\xff\xfe  earful-transcribe\n",
        )
        .unwrap();
        let error = pin(&installed(&dir.join("earful")).unwrap()).unwrap_err();
        assert!(
            error.starts_with(&format!(
                "cannot read {}",
                dir.join("libexec").join(LIST).display()
            )),
            "{error}"
        );
        // No permission to read it (as root every file is readable, so this part is skipped there).
        let dir = tarball(
            "earful-pin-no-permission",
            &[("earful-transcribe", A)],
            Some(&[("earful-transcribe", A)]),
        );
        let list = dir.join("libexec").join(LIST);
        std::fs::set_permissions(&list, std::os::unix::fs::PermissionsExt::from_mode(0o000))
            .unwrap();
        if std::fs::read(&list).is_err() {
            let error = pin(&installed(&dir.join("earful")).unwrap()).unwrap_err();
            assert!(
                error.starts_with(&format!("cannot read {}", list.display())),
                "{error}"
            );
            assert!(error.contains("ermission denied"), "{error}");
        }
    }

    #[test]
    fn the_development_layout_runs_its_builds_unpinned() {
        let dir = Scratch::new("earful-pin-dev");
        std::fs::write(dir.join("earful-transcribe"), A).unwrap();
        std::fs::write(dir.join("earful-transcribe-vulkan"), B).unwrap();
        let pinned = pinned(&dir).unwrap();
        assert!(!pinned.pinned());
        assert_eq!(read(&pinned.build(Variant::Vulkan).unwrap().exec_path()), B);
        // With a list there, it is checked all the same: a folder that has a list is checked in every layout.
        std::fs::write(dir.join(LIST), format!("{}  earful-transcribe\n", sha(A))).unwrap();
        let error = pin(&installed(&dir.join("earful")).unwrap()).unwrap_err();
        assert!(
            error.ends_with("earful-transcribe-vulkan is not listed in earful-transcribe.sha256"),
            "{error}"
        );
    }
}
