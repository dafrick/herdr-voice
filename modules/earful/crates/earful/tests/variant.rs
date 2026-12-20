//! The release layout's start-up choice (earful::variant): a copy of `earful` with fake builds in `libexec/`.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_earful");

/// A folder laid out like a release: `earful` and the given fake builds in `libexec/`.
///
/// Every executable here is written by a child process. Written from this one, a child that another test forks
/// at that moment inherits the open file until it execs, and running the file then fails with "text file busy"
/// (ETXTBSY). Renaming would not help: the open file is the same inode.
fn release(name: &str, fakes: &[(&str, &str)]) -> PathBuf {
    let root = std::env::temp_dir().join(format!("earful-release-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(root.join("libexec")).unwrap();
    let copied = Command::new("cp")
        .arg(BIN)
        .arg(root.join("earful"))
        .status()
        .unwrap();
    assert!(copied.success());
    for (file, body) in fakes {
        let mut child = Command::new("sh")
            .args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"])
            .arg(root.join("libexec").join(file))
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        write!(stdin, "#!/bin/sh\n{body}\n").unwrap();
        drop(stdin);
        assert!(child.wait().unwrap().success());
    }
    root
}

fn run(root: &Path, args: &[&str]) -> String {
    run_env(root, args, &[])
}

fn run_env(root: &Path, args: &[&str], env: &[(&str, &str)]) -> String {
    let out = Command::new(root.join("earful"))
        .args(args)
        .env_remove("EARFUL_PROBE_VULKAN")
        .env_remove("EARFUL_VARIANT")
        .envs(env.iter().copied())
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    String::from_utf8(out.stdout).unwrap()
}

/// A Vulkan build whose probe exits `probe`, and that prints its arguments otherwise.
fn vulkan(probe: u8) -> String {
    format!("if [ \"$EARFUL_PROBE_VULKAN\" = 1 ]; then exit {probe}; fi\necho \"vulkan $*\"")
}

#[test]
fn serve_hands_over_to_vulkan_when_a_device_starts() {
    let root = release(
        "vulkan",
        &[
            ("earful-vulkan", &vulkan(0)),
            ("earful-v3", "echo \"v3 $*\""),
        ],
    );
    assert_eq!(
        run(&root, &["serve", "--detach"]),
        "vulkan serve --detach\n"
    );
}

#[test]
fn serve_falls_back_to_the_cpu_build_for_this_cpu_without_vulkan() {
    let root = release(
        "cpu",
        &[
            ("earful-vulkan", &vulkan(127)),
            ("earful-v3", "echo \"v3 $*\""),
        ],
    );
    let out = run(&root, &["serve", "--help"]);
    if earful::variant::cpu_has_v3() {
        assert_eq!(out, "v3 serve --help\n");
    } else {
        assert!(out.contains("Run the service in the foreground"), "{out}");
    }
}

#[test]
fn serve_stays_on_the_entry_point_without_other_builds() {
    let root = release("baseline", &[]);
    assert!(run(&root, &["serve", "--help"]).contains("Run the service in the foreground"));
}

#[test]
fn other_commands_never_hand_over() {
    let root = release(
        "other",
        &[
            ("earful-vulkan", &vulkan(0)),
            ("earful-v3", "echo \"v3 $*\""),
        ],
    );
    let out = run(&root, &["version", "--json"]);
    assert!(out.contains("\"protocol\""), "{out}");
}

#[test]
fn the_chosen_build_starts_without_engine_variables() {
    // switch-to-transcribe-cpp design 4: transcribe.cpp reads `TRANSCRIBE_*` at run time, and
    // `TRANSCRIBE_DUMP_DIR` makes it write data derived from the person's audio to disk.
    let root = release(
        "engine-env",
        &[(
            "earful-v3",
            "echo \"v3 $*\"; env | grep '^TRANSCRIBE_' || true",
        )],
    );
    let out = run_env(
        &root,
        &["serve", "--detach"],
        &[
            ("EARFUL_VARIANT", "v3"),
            ("TRANSCRIBE_DUMP_DIR", "/nonexistent/dump"),
            ("TRANSCRIBE_NO_MMAP", "1"),
        ],
    );
    assert_eq!(out, "v3 serve --detach\n");
}

#[cfg(not(feature = "vulkan"))]
#[test]
fn the_probe_fails_in_a_build_without_vulkan() {
    let out = Command::new(BIN)
        .env("EARFUL_PROBE_VULKAN", "1")
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(out.stdout.is_empty());
}

#[test]
fn earful_variant_forces_a_build() {
    let fakes = [
        ("earful-vulkan", vulkan(0)),
        ("earful-v3", "echo \"v3 $*\"".to_owned()),
    ];
    let fakes: Vec<(&str, &str)> = fakes.iter().map(|(f, b)| (*f, b.as_str())).collect();
    let root = release("forced", &fakes);
    let cpu = run_env(&root, &["serve", "--help"], &[("EARFUL_VARIANT", "cpu")]);
    assert!(cpu.contains("Run the service in the foreground"), "{cpu}");
    assert_eq!(
        run_env(&root, &["serve"], &[("EARFUL_VARIANT", "v3")]),
        "v3 serve\n"
    );
}

#[test]
fn only_probe_vulkan_1_is_a_probe() {
    let out = Command::new(BIN)
        .args(["version", "--json"])
        .env("EARFUL_PROBE_VULKAN", "0")
        .output()
        .unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("\"protocol\""));
}
