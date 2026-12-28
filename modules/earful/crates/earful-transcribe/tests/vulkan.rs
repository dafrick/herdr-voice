//! The Vulkan build's refusals (isolate-speech-engine design 4), on its test-mode build: it never runs without
//! Landlock's file rules. Runs in `just model-test`; skipped where `/dev/dri` has no render node, since the Vulkan
//! build refuses to start there before Landlock (condition L3).
#![cfg(all(feature = "test-mode", feature = "vulkan"))]

#[expect(dead_code, reason = "this test uses only part of the shared helpers")]
mod common;

use std::process::{Command, Stdio};

use common::{WORKER, script};

fn render_node() -> bool {
    std::fs::read_dir("/dev/dri")
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.starts_with("renderD"))
        })
}

#[test]
fn the_vulkan_build_refuses_to_run_without_landlock() {
    if !render_node() {
        eprintln!("skipped: no GPU render node in /dev/dri");
        return;
    }
    let file = script("vulkan-no-landlock");
    let cache = file.dir.join("shader-cache");
    std::fs::create_dir(&cache).unwrap();
    let run = |abi: &str| {
        Command::new(WORKER)
            .arg("--service-pid")
            .arg(std::process::id().to_string())
            .arg("--models")
            .arg(&file.dir)
            .arg("--shader-cache")
            .arg(&cache)
            .args(["--landlock-abi", abi, "--report"])
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .output()
            .unwrap()
    };
    let refused = run("0");
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert_eq!(refused.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("runs only with Landlock's file rules"),
        "{stderr}"
    );
    // At ABI 1, which has the file rules, the same build starts and reports.
    let started = run("1");
    assert!(
        started.status.success(),
        "{}",
        String::from_utf8_lossy(&started.stderr)
    );
}
