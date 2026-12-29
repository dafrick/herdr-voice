//! The worker in `earful version --json` for each layout (isolate-speech-engine design 5, 10a, 13; tasks 4.5, 5.1):
//! a copy of `earful` with copies of the test-mode worker, which `just earful-test` builds into `target/test-worker/`.
//! The release layout is pinned to `libexec/earful-transcribe.sha256`; the development layout runs unpinned.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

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
    // What the service itself is, still: which release is broken. It has no engine of its own to report on.
    assert_eq!(out["protocol"], earful_proto::PROTOCOL_VERSION, "{out}");
    assert!(out["version"].is_string(), "{out}");
    assert!(out.get("cpu_features").is_none(), "{out}");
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
    // What the build's ggml was built for, from the worker itself (design 13), and only there.
    assert!(cpu["cpu_features"].is_array(), "{out}");
    assert!(out.get("cpu_features").is_none(), "{out}");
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
fn an_earful_in_libexec_never_runs_the_workers_beside_it_unpinned() {
    // An `earful` copied into `libexec/` (here named as the old service builds were, `earful-v3`) finds the
    // workers in its own folder; without the list that is a broken release, not the development layout (#234
    // review).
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
        "libexec is there, so this is a release, but it has no earful-transcribe",
    );
}

#[test]
fn a_listed_file_that_is_not_the_worker_is_a_broken_install() {
    // Listed with its hash, but it does not behave as the worker (here a script that fails): the list and the build
    // were replaced together, or the release shipped a bad pair. Only the worker's own refusal says it cannot run
    // here (#234 review).
    let root = Scratch::new("earful-install-not-the-worker");
    std::fs::create_dir_all(root.join("libexec")).unwrap();
    cp(Path::new(BIN), &root.join("earful"));
    let worker = root.join("libexec/earful-transcribe");
    sh(
        "printf '#!/bin/sh\\necho nope >&2\\nexit 1\\n' > \"$1\" && chmod 755 \"$1\"",
        &[&worker],
    );
    let line = format!("{}  earful-transcribe\n", sha256(&worker));
    std::fs::write(root.join("libexec/earful-transcribe.sha256"), line).unwrap();
    assert_broken(&root, "earful-transcribe does not report: it exits");
}

#[test]
fn a_listed_worker_this_system_will_not_execute_cannot_run_here() {
    // The listed build, but not executable here (a `noexec` mount, or no execute permission): reinstalling in the
    // same place cannot help, so it is not `broken_install`.
    let root = release("not-executable", true);
    sh(
        "chmod 644 \"$1\"",
        &[&root.join("libexec/earful-transcribe")],
    );
    let (code, out) = version(&root);
    assert_eq!(code, 1, "{out}");
    let error = &out["error"];
    assert_eq!(error["code"], "worker_unavailable", "{out}");
    let message = error["message"].as_str().unwrap();
    assert!(
        message.starts_with(
            "Earful's speech engine cannot run on this system: this system will not run "
        ),
        "{message}"
    );
    assert!(message.contains("noexec"), "{message}");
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

/// The log lines `earful serve` of the copy at `root` writes before it listens, with `vars`; the service is then
/// stopped.
fn serve_log(root: &Path, vars: &[(&str, &str)]) -> Vec<String> {
    serve_log_then(root, vars, |_| {})
}

/// [`serve_log`], with `listening` called with the service's pid once it listens, before it is stopped.
fn serve_log_then(root: &Path, vars: &[(&str, &str)], listening: impl FnOnce(u32)) -> Vec<String> {
    let run = root.join("run");
    std::fs::create_dir_all(&run).unwrap();
    sh("chmod 700 \"$1\"", &[&run]);
    let mut child = Command::new(root.join("earful"))
        .arg("serve")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", root.join("home"))
        .env("XDG_RUNTIME_DIR", &run)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_DATA_HOME", root.join("data"))
        .env("XDG_CACHE_HOME", root.join("cache"))
        .envs(vars.iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = Vec::new();
    // The service writes its start-up lines and then "listening on"; reading stops there (or at its exit).
    for line in BufReader::new(child.stderr.take().unwrap()).lines() {
        let line = line.unwrap();
        let listening = line.contains("listening on");
        lines.push(line);
        if listening {
            break;
        }
    }
    if lines.last().is_some_and(|l| l.contains("listening on")) {
        listening(child.id());
    }
    let _ = child.kill();
    let _ = child.wait();
    lines
}

// A debug or test-mode build, whose service stays dumpable, so its maps can be read (isolate-speech-engine design 2b).
#[cfg(any(debug_assertions, feature = "test-mode"))]
#[test]
fn the_release_service_never_loads_a_vulkan_driver_itself() {
    // isolate-speech-engine design 2a, 8 (#236, #237 reviews): only the Vulkan worker loads GPU drivers. The service,
    // with a Vulkan worker build in its install, has no Vulkan driver (an ICD, which only listing the devices loads)
    // mapped once it listens, and wrote no Mesa shader cache. The service links no engine, so not the Vulkan loader
    // either; `just model-test` runs it where the drivers are too, as a release build with test mode. The service's
    // code is the release's: test mode changes only what a test script can make it do, and whether it stays
    // dumpable.
    let root = release("no-vulkan-in-service", false);
    let vulkan = root.join("libexec/earful-transcribe-vulkan");
    cp(&test_worker(), &vulkan);
    let list = format!(
        "{}  earful-transcribe\n{}  earful-transcribe-vulkan\n",
        sha256(&root.join("libexec/earful-transcribe")),
        sha256(&vulkan)
    );
    std::fs::write(root.join("libexec/earful-transcribe.sha256"), list).unwrap();
    let mut maps = None;
    let log = serve_log_then(&root, &[], |pid| {
        maps = Some(std::fs::read_to_string(format!("/proc/{pid}/maps")).unwrap());
    });
    let maps = maps.unwrap_or_else(|| panic!("it did not listen: {log:?}"));
    assert!(maps.contains("earful"), "{maps}");
    // Mesa's drivers are `libvulkan_<name>.so`, NVIDIA's `libGLX_nvidia.so` with its `libnvidia-*` libraries.
    let drivers: Vec<&str> = maps
        .lines()
        .filter(|l| l.contains("libvulkan_") || l.contains("nvidia"))
        .collect();
    assert!(drivers.is_empty(), "{drivers:#?}");
    assert!(!maps.contains("libvulkan"), "{maps}");
    assert!(!root.join("cache/mesa_shader_cache").exists());
    assert!(!root.join("cache/mesa_shader_cache_db").exists());
}

// An optimised build without test mode, as a release is: `just model-test` runs it.
#[cfg(not(any(debug_assertions, feature = "test-mode")))]
#[test]
fn a_release_build_service_closes_its_proc_to_other_processes_of_its_user() {
    // isolate-speech-engine design 2b, task 4.6: a release build sets itself not dumpable before it holds
    // anything, so another process of the same user (this test, the worker) can read neither its environment nor
    // its memory map, nor open its memory. The release smoke test checks the same on the release build.
    let root = release("not-dumpable", true);
    let mut seen = None;
    let log = serve_log_then(&root, &[], |pid| {
        let refused = |file: &str| {
            std::fs::File::open(format!("/proc/{pid}/{file}"))
                .and_then(|mut f| std::io::Read::read(&mut f, &mut [0; 1]))
                .err()
                .map(|e| e.kind())
        };
        seen = Some([refused("environ"), refused("maps"), refused("mem")]);
    });
    let seen = seen.unwrap_or_else(|| panic!("it did not listen: {log:?}"));
    use std::io::ErrorKind::PermissionDenied;
    assert_eq!(seen, [Some(PermissionDenied); 3], "environ, maps, mem");
}

#[test]
fn a_release_service_never_hands_over_to_an_old_service_build_and_pins_its_workers() {
    // A service build left in `libexec/` by an older release is never run: `serve` stays itself and pins the worker
    // builds (isolate-speech-engine design 5, 9).
    let root = release("serve-variant", true);
    cp(Path::new(BIN), &root.join("libexec/earful-v3"));
    // `EARFUL_VARIANT=v3` names a worker build this install lacks, so the CPU worker runs, with a warning.
    let log = serve_log(&root, &[("EARFUL_VARIANT", "v3")]);
    assert!(
        !log.iter().any(|l| l.contains("running the v3 build")),
        "{log:?}"
    );
    assert!(
        log.iter()
            .any(|l| l.contains(": running the cpu worker build")),
        "{log:?}"
    );
    assert!(
        !log.iter().any(|l| l.contains("install is broken")),
        "{log:?}"
    );
    // The list gone: a broken install, said at start, before the service serves.
    sh(
        "rm \"$1\"",
        &[&root.join("libexec/earful-transcribe.sha256")],
    );
    let log = serve_log(&root, &[("EARFUL_VARIANT", "v3")]);
    let broken = log
        .iter()
        .position(|l| {
            l.starts_with("earful: error: Earful's install is broken: ")
                && l.contains("earful-transcribe.sha256 is missing")
                && l.ends_with("; reinstall Earful")
        })
        .unwrap_or_else(|| panic!("{log:?}"));
    let listening = log.iter().position(|l| l.contains("listening on")).unwrap();
    assert!(broken < listening, "{log:?}");
}

#[test]
fn a_release_service_pins_its_workers_at_start() {
    let root = release("serve", true);
    sh(
        "printf x >> \"$1\"",
        &[&root.join("libexec/earful-transcribe")],
    );
    let log = serve_log(&root, &[]);
    assert!(
        log.iter().any(
            |l| l.starts_with("earful: error: Earful's install is broken: ")
                && l.contains("earful-transcribe is not the build Earful was released with")
        ),
        "{log:?}"
    );
}
