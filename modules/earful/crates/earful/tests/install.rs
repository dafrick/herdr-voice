//! The worker in `earful version --json` for each layout (isolate-speech-engine design 5, 10a, 13; tasks 4.5, 5.1):
//! a copy of `earful` with copies of the test-mode worker, which `just earful-test` builds into `target/test-worker/`.
//! The release layout is pinned to `libexec/earful-transcribe.sha256`; the development layout runs unpinned.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use sha2::{Digest, Sha256};

#[path = "common/scratch.rs"]
mod scratch;
use scratch::Scratch;

const BIN: &str = env!("CARGO_BIN_EXE_earful");

fn test_worker() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/test-worker/earful-transcribe")
}

/// Copies through a child process, so no other test's child inherits an open executable (ETXTBSY, see
/// `tests/variant.rs`).
fn cp(from: &Path, to: &Path) {
    assert!(
        Command::new("cp")
            .arg(from)
            .arg(to)
            .status()
            .unwrap()
            .success()
    );
}

fn sh(script: &str, args: &[&Path]) {
    assert!(
        Command::new("sh")
            .args(["-c", script, "sh"])
            .args(args)
            .status()
            .unwrap()
            .success()
    );
}

fn sha256(file: &Path) -> String {
    let digest = Sha256::digest(std::fs::read(file).unwrap());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// A release folder: `earful`, `libexec/earful-transcribe` and, with `list`, its hash list.
fn release(name: &str, list: bool) -> Scratch {
    let root = Scratch::new(&format!("earful-install-{name}"));
    std::fs::create_dir_all(root.join("libexec")).unwrap();
    cp(Path::new(BIN), &root.join("earful"));
    let worker = root.join("libexec/earful-transcribe");
    cp(&test_worker(), &worker);
    if list {
        let line = format!("{}  earful-transcribe\n", sha256(&worker));
        std::fs::write(root.join("libexec/earful-transcribe.sha256"), line).unwrap();
    }
    root
}

/// `earful version --json` of the copy at `root`, with its own folders: exit code and output.
fn version(root: &Path) -> (i32, Value) {
    version_of(root, "earful")
}

/// [`version`] of the binary `exe` under `root`.
fn version_of(root: &Path, exe: &str) -> (i32, Value) {
    let out = Command::new(root.join(exe))
        .args(["version", "--json"])
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", root.join("home"))
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_DATA_HOME", root.join("data"))
        .env("XDG_CACHE_HOME", root.join("cache"))
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let value = serde_json::from_str(stdout.trim())
        .unwrap_or_else(|_| panic!("not JSON: {stdout:?} {out:?}"));
    (out.status.code().unwrap_or(-1), value)
}

/// A broken install: exit 1, `broken_install`, the message containing `says`, and the hint to reinstall.
fn assert_broken(root: &Path, says: &str) {
    let (code, out) = version(root);
    assert_eq!(code, 1, "{out}");
    let error = &out["error"];
    assert_eq!(error["code"], "broken_install", "{out}");
    let message = error["message"].as_str().unwrap();
    assert!(
        message.starts_with("Earful's install is broken: "),
        "{message}"
    );
    assert!(message.contains(says), "{message}");
    assert_eq!(error["hint"], "Reinstall Earful.");
    // What the service itself is, still: which release is broken, and what its own engine was built for.
    assert_eq!(out["protocol"], earful_proto::PROTOCOL_VERSION, "{out}");
    assert!(
        out["version"].is_string() && out["cpu_features"].is_array(),
        "{out}"
    );
    assert!(out.get("worker").is_none(), "{out}");
}

#[test]
fn a_release_reports_its_pinned_worker_and_the_sandbox_it_gets() {
    let root = release("pinned", true);
    let (code, out) = version(&root);
    assert_eq!(code, 0, "{out}");
    let worker = &out["worker"];
    assert_eq!(worker["pinned"], true, "{out}");
    assert_eq!(worker["chosen_cpu"], "cpu", "{out}");
    let cpu = &worker["builds"]["cpu"];
    assert_eq!(cpu["version"], env!("CARGO_PKG_VERSION"), "{out}");
    assert_eq!(
        Path::new(cpu["file"].as_str().unwrap()),
        root.canonicalize()
            .unwrap()
            .join("libexec/earful-transcribe")
    );
    let confined = cpu["sandbox"]["confined"].as_array().unwrap();
    for part in ["descriptors", "privileges", "dumps", "syscalls"] {
        assert!(confined.iter().any(|c| c == part), "{out}");
    }
    assert!(
        root.join("data/earful/models").is_dir(),
        "the models folder is made first"
    );
}

#[test]
fn a_release_whose_worker_is_not_the_listed_build_is_broken() {
    let root = release("changed", true);
    sh(
        "printf x >> \"$1\"",
        &[&root.join("libexec/earful-transcribe")],
    );
    assert_broken(
        &root,
        "earful-transcribe is not the build Earful was released with",
    );
}

#[test]
fn a_release_without_its_hash_list_is_broken() {
    let root = release("no-list", false);
    assert_broken(&root, "earful-transcribe.sha256 is missing");
}

#[test]
fn a_release_without_its_worker_is_broken() {
    let root = release("no-worker", true);
    sh("rm \"$1\"", &[&root.join("libexec/earful-transcribe")]);
    assert_broken(&root, "earful-transcribe is missing");
}

#[test]
fn a_release_with_a_worker_build_it_does_not_list_is_broken() {
    let root = release("unlisted", true);
    cp(&test_worker(), &root.join("libexec/earful-transcribe-v3"));
    assert_broken(
        &root,
        "earful-transcribe-v3 is not listed in earful-transcribe.sha256",
    );
}

#[test]
fn a_service_variant_in_libexec_never_runs_the_workers_beside_it_unpinned() {
    // `libexec/earful-v3` finds the workers in its own folder; without the list that is a broken release, not the
    // development layout (#234 review).
    let root = release("variant", false);
    cp(Path::new(BIN), &root.join("libexec/earful-v3"));
    let (code, out) = version_of(&root, "libexec/earful-v3");
    assert_eq!(code, 1, "{out}");
    assert_eq!(out["error"]["code"], "broken_install", "{out}");
    assert!(
        out["error"]["message"]
            .as_str()
            .unwrap()
            .contains("earful-transcribe.sha256 is missing"),
        "{out}"
    );
}

#[test]
fn a_worker_moved_next_to_earful_beside_the_release_list_is_refused() {
    let root = release("mixed", true);
    sh(
        "mv \"$1\" \"$2\"",
        &[
            &root.join("libexec/earful-transcribe"),
            &root.join("earful-transcribe"),
        ],
    );
    assert_broken(
        &root,
        "holds the worker builds or their list, but not earful-transcribe",
    );
}

#[test]
fn a_listed_worker_that_refuses_to_run_here_is_unavailable_not_a_broken_install() {
    // A build that is the listed one but refuses to run on this machine (seccomp or Landlock missing, a CPU it
    // cannot use; here a script that exits 1): reinstalling cannot help, so it is not `broken_install` (#234 review).
    let root = Scratch::new("earful-install-refuses");
    std::fs::create_dir_all(root.join("libexec")).unwrap();
    cp(Path::new(BIN), &root.join("earful"));
    let worker = root.join("libexec/earful-transcribe");
    sh(
        "printf '#!/bin/sh\\necho nope >&2\\nexit 1\\n' > \"$1\" && chmod 755 \"$1\"",
        &[&worker],
    );
    let line = format!("{}  earful-transcribe\n", sha256(&worker));
    std::fs::write(root.join("libexec/earful-transcribe.sha256"), line).unwrap();
    let (code, out) = version(&root);
    assert_eq!(code, 1, "{out}");
    let error = &out["error"];
    assert_eq!(error["code"], "worker_unavailable", "{out}");
    let message = error["message"].as_str().unwrap();
    assert!(
        message.starts_with("Earful's speech engine cannot run on this system: "),
        "{message}"
    );
    assert!(message.contains("earful-transcribe"), "{message}");
    let hint = error["hint"].as_str().unwrap();
    assert!(hint.starts_with("Reinstalling will not help"), "{hint}");
    assert_eq!(out["protocol"], earful_proto::PROTOCOL_VERSION, "{out}");
}

#[test]
fn the_development_layout_runs_its_worker_unpinned() {
    let root = Scratch::new("earful-install-dev");
    cp(Path::new(BIN), &root.join("earful"));
    cp(&test_worker(), &root.join("earful-transcribe"));
    let (code, out) = version(&root);
    assert_eq!(code, 0, "{out}");
    assert_eq!(out["worker"]["pinned"], false, "{out}");
    assert_eq!(
        out["worker"]["builds"]["cpu"]["version"],
        env!("CARGO_PKG_VERSION")
    );
}
