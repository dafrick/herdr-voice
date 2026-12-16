//! The release layout's start-up choice (earful::variant): a copy of `earful` with fake builds in `libexec/`.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_earful");

/// A folder laid out like a release: `earful` and the given fake builds in `libexec/`.
fn release(name: &str, fakes: &[(&str, &str)]) -> PathBuf {
    let root = std::env::temp_dir().join(format!("earful-release-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(root.join("libexec")).unwrap();
    fs::copy(BIN, root.join("earful")).unwrap();
    for (file, body) in fakes {
        let path = root.join("libexec").join(file);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    root
}

fn run(root: &Path, args: &[&str]) -> String {
    // Tests run in parallel: a child forked by another test may still hold the copy open for writing for a
    // moment, which makes exec fail with "text file busy". Retry briefly.
    let mut tries = 0;
    let out = loop {
        match Command::new(root.join("earful"))
            .args(args)
            .env_remove("EARFUL_PROBE_VULKAN")
            .output()
        {
            Err(e) if e.raw_os_error() == Some(26) && tries < 50 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            other => break other.unwrap(),
        }
    };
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
